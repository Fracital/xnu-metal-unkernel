#!/usr/bin/env python3
"""Build a Case-sensitive HFS+ (HFSX) disk image and UDZO .dmg from a directory tree.

Pure Python 3 standard library, no root required. Used by scripts/make-disk.sh
when building a macOS disk image remotely over SSH on a Linux host.
"""
import argparse
import base64
import os
import stat
import struct
import sys
import time
import unicodedata
import zlib

BLOCK_SIZE = 4096
SECTOR_SIZE = 512
CAT_NODE_SIZE = 8192
EXT_NODE_SIZE = 4096
MAC_EPOCH_OFFSET = 2082844800

K_HFSX_SIG = 0x4858
K_HFSX_VERSION = 5
K_HFS_VOL_UNMOUNTED = 0x00000100
K_HFS_BINARY_COMPARE = 0xBC
K_BT_BIG_KEYS = 0x00000002
K_BT_VAR_INDEX_KEYS = 0x00000004

K_BT_LEAF_NODE = -1
K_BT_INDEX_NODE = 0
K_BT_HEADER_NODE = 1
K_BT_MAP_NODE = 2

K_HFS_ROOT_PARENT_ID = 1
K_HFS_ROOT_FOLDER_ID = 2
K_HFS_FIRST_USER_ID = 16

K_HFS_FOLDER_RECORD = 1
K_HFS_FILE_RECORD = 2
K_HFS_FOLDER_THREAD = 3
K_HFS_FILE_THREAD = 4

UDIF_T_ZERO = 0x00000000
UDIF_T_ZLIB = 0x80000005
UDIF_T_END = 0xFFFFFFFF


def parse_size(s):
    s = s.strip().lower()
    mult = 1
    if s.endswith('g') or s.endswith('gb'):
        mult = 1024 ** 3
        s = s.rstrip('gb')
    elif s.endswith('m') or s.endswith('mb'):
        mult = 1024 ** 2
        s = s.rstrip('mb')
    elif s.endswith('k') or s.endswith('kb'):
        mult = 1024
        s = s.rstrip('kb')
    n = int(float(s) * mult)
    return ((n + BLOCK_SIZE - 1) // BLOCK_SIZE) * BLOCK_SIZE


def mac_time(ts):
    v = int(ts) + MAC_EPOCH_OFFSET
    if v < 0:
        return 0
    if v > 0xFFFFFFFF:
        return 0xFFFFFFFF
    return v


def encode_hfs_name(name):
    # HFS+ stores POSIX ':' as '/' on disk and decomposes non-ASCII names to NFD.
    name = name.replace(':', '/')
    if not name.isascii():
        name = unicodedata.normalize('NFD', name)
    raw = name.encode('utf-16-be')
    units = struct.unpack(f'>{len(raw) // 2}H', raw)
    return raw, units


def make_cat_key(parent_id, name_raw, unit_count):
    key_len = 6 + len(name_raw)
    return struct.pack('>HIH', key_len, parent_id, unit_count) + name_raw


def make_fork_data(logical_size, clump_size, start_block, block_count):
    if block_count == 0:
        return struct.pack('>QII', 0, clump_size, 0) + b'\x00' * 64
    return struct.pack('>QIIII', logical_size, clump_size, block_count, start_block, block_count) + b'\x00' * 56


def load_owners(root_dir):
    """Parse System/Library/xnu-wasm/xnu-wasm-owners if present."""
    path = os.path.join(root_dir, 'System', 'Library', 'xnu-wasm', 'xnu-wasm-owners')
    exact = {}
    recursive = []
    if not os.path.isfile(path):
        return exact, recursive
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            parts = line.split(None, 4)
            if len(parts) != 5:
                continue
            uid_s, gid_s, mode_s, rec_s, target = parts
            uid = int(uid_s)
            gid = int(gid_s)
            mode = None if mode_s == '-' else int(mode_s, 8)
            norm = '/' + target.strip('/')
            if rec_s == 'R':
                recursive.append((norm, uid, gid, mode))
            else:
                exact[norm] = (uid, gid, mode)
    # Sort recursive rules shortest-first so deeper rules win
    recursive.sort(key=lambda x: len(x[0]))
    return exact, recursive


def resolve_owner(rel_path, default_mode, exact, recursive):
    uid, gid, mode = 0, 0, default_mode
    for prefix, r_uid, r_gid, r_mode in recursive:
        if rel_path == prefix or rel_path.startswith(prefix + '/'):
            uid, gid = r_uid, r_gid
            if r_mode is not None:
                mode = (mode & 0o170000) | (r_mode & 0o7777)
    if rel_path in exact:
        e_uid, e_gid, e_mode = exact[rel_path]
        uid, gid = e_uid, e_gid
        if e_mode is not None:
            mode = (mode & 0o170000) | (e_mode & 0o7777)
    return uid, gid, mode


def pack_btree_nodes(records, node_size, kind, height):
    """Pack sorted byte records into B-tree nodes (leaf or index)."""
    nodes = []
    cur = []
    used = 14 + 2  # BTNodeDescriptor + free-space offset slot

    for rec in records:
        need = len(rec) + 2  # record bytes + 2-byte offset entry
        if cur and used + need > node_size:
            nodes.append(cur)
            cur = []
            used = 14 + 2
        if 14 + 2 + need > node_size:
            raise ValueError(f'B-tree record ({len(rec)} bytes) exceeds node size {node_size}')
        cur.append(rec)
        used += need
    if cur or not nodes:
        nodes.append(cur)
    return nodes


def serialize_btree_node(records, node_size, f_link, b_link, kind, height):
    buf = bytearray(node_size)
    struct.pack_into('>IIbbHH', buf, 0, f_link, b_link, kind, height, len(records), 0)
    pos = 14
    offsets = []
    for rec in records:
        offsets.append(pos)
        buf[pos:pos + len(rec)] = rec
        pos += len(rec)
    offsets.append(pos)  # free space offset
    # Write offsets in reverse order at end of node
    off_pos = node_size - 2
    for o in offsets:
        struct.pack_into('>H', buf, off_pos, o)
        off_pos -= 2
    return bytes(buf)


def build_catalog_btree(entries, volname):
    """Build all Catalog B-tree nodes from sorted (sort_key, key_bytes, record_bytes)."""
    entries.sort(key=lambda x: x[0])
    leaf_records = [(k, k + r) for _, k, r in entries]
    total_leaf_recs = len(leaf_records)

    # Pack leaves first (keep first key of each leaf for index building)
    leaf_groups = []
    cur = []
    cur_first_key = None
    used = 14 + 2
    for key_bytes, full_rec in leaf_records:
        need = len(full_rec) + 2
        if cur and used + need > CAT_NODE_SIZE:
            leaf_groups.append((cur_first_key, cur))
            cur = []
            cur_first_key = None
            used = 14 + 2
        if cur_first_key is None:
            cur_first_key = key_bytes
        cur.append(full_rec)
        used += need
    if cur:
        leaf_groups.append((cur_first_key, cur))

    # Build levels bottom-up.
    # Node numbering:
    #   Node 0: Header Node
    #   Nodes 1..M: Map Nodes (only if total nodes > header map capacity)
    #   Then leaf nodes, then index level 2, ..., then root node.
    # Compute header map capacity: 7936 bytes * 8 = 63488 nodes.
    header_map_bits = (CAT_NODE_SIZE - 248 - 8) * 8
    map_node_bits = (CAT_NODE_SIZE - 14 - 4) * 8

    # First, determine how many non-header/non-map nodes exist by building index levels
    # with placeholder node IDs, then compute map node count and assign final IDs.
    def build_levels(base_id):
        levels = []
        # Level 1: leaves
        leaf_start = base_id
        levels.append((K_BT_LEAF_NODE, 1, leaf_start, leaf_groups))
        prev_start = leaf_start
        prev_groups = leaf_groups
        height = 2
        while len(prev_groups) > 1:
            idx_items = []
            for i, (first_key, _) in enumerate(prev_groups):
                child_id = prev_start + i
                idx_items.append((first_key, first_key + struct.pack('>I', child_id)))
            idx_groups = []
            cur_i = []
            cur_fk = None
            u = 14 + 2
            for fk, irec in idx_items:
                need = len(irec) + 2
                if cur_i and u + need > CAT_NODE_SIZE:
                    idx_groups.append((cur_fk, cur_i))
                    cur_i = []
                    cur_fk = None
                    u = 14 + 2
                if cur_fk is None:
                    cur_fk = fk
                cur_i.append(irec)
                u += need
            if cur_i:
                idx_groups.append((cur_fk, cur_i))
            next_start = prev_start + len(prev_groups)
            levels.append((K_BT_INDEX_NODE, height, next_start, idx_groups))
            prev_start = next_start
            prev_groups = idx_groups
            height += 1
        total = prev_start + len(prev_groups)
        return levels, total

    num_map_nodes = 0
    while True:
        levels, total_nodes = build_levels(1 + num_map_nodes)
        need_maps = 0
        if total_nodes > header_map_bits:
            need_maps = (total_nodes - header_map_bits + map_node_bits - 1) // map_node_bits
        if need_maps == num_map_nodes:
            break
        num_map_nodes = need_maps

    tree_depth = len(levels)
    root_node = levels[-1][2]
    first_leaf = levels[0][2]
    last_leaf = first_leaf + len(levels[0][3]) - 1

    # Build Header Node (node 0)
    hdr = bytearray(CAT_NODE_SIZE)
    hdr_flink = 1 if num_map_nodes > 0 else 0
    struct.pack_into('>IIbbHH', hdr, 0, hdr_flink, 0, K_BT_HEADER_NODE, 0, 3, 0)
    # BTHeaderRec at offset 14 (106 bytes)
    struct.pack_into(
        '>HIIIIHHIIHIBBI',
        hdr,
        14,
        tree_depth,
        root_node,
        total_leaf_recs,
        first_leaf,
        last_leaf,
        CAT_NODE_SIZE,
        516,
        total_nodes,
        0,  # freeNodes
        0,  # reserved1
        65536,  # clumpSize
        0,  # btreeType
        K_HFS_BINARY_COMPARE,
        K_BT_BIG_KEYS | K_BT_VAR_INDEX_KEYS,
    )
    # Map record at offset 248
    map_bytes_hdr = CAT_NODE_SIZE - 248 - 8
    bits_in_hdr = min(total_nodes, map_bytes_hdr * 8)
    full_bytes = bits_in_hdr // 8
    rem_bits = bits_in_hdr % 8
    hdr[248:248 + full_bytes] = b'\xff' * full_bytes
    if rem_bits:
        hdr[248 + full_bytes] = (0xFF << (8 - rem_bits)) & 0xFF
    # Offsets at end of header node
    struct.pack_into('>HHHH', hdr, CAT_NODE_SIZE - 8, CAT_NODE_SIZE - 8, 248, 120, 14)

    out_nodes = [bytes(hdr)]

    # Build Map Nodes if any
    bit_offset = map_bytes_hdr * 8
    map_bytes_node = CAT_NODE_SIZE - 14 - 4
    for m in range(num_map_nodes):
        mn = bytearray(CAT_NODE_SIZE)
        next_m = (m + 2) if (m + 1 < num_map_nodes) else 0
        struct.pack_into('>IIbbHH', mn, 0, next_m, 0, K_BT_MAP_NODE, 0, 1, 0)
        bits_here = min(total_nodes - bit_offset, map_bytes_node * 8)
        fb = bits_here // 8
        rb = bits_here % 8
        mn[14:14 + fb] = b'\xff' * fb
        if rb:
            mn[14 + fb] = (0xFF << (8 - rb)) & 0xFF
        struct.pack_into('>HH', mn, CAT_NODE_SIZE - 4, 14 + map_bytes_node, 14)
        out_nodes.append(bytes(mn))
        bit_offset += map_bytes_node * 8

    # Serialize leaf and index nodes
    for kind, height, start_id, groups in levels:
        n = len(groups)
        for i, (_, recs) in enumerate(groups):
            f_link = (start_id + i + 1) if (i + 1 < n) else 0
            b_link = (start_id + i - 1) if (i > 0) else 0
            out_nodes.append(serialize_btree_node(recs, CAT_NODE_SIZE, f_link, b_link, kind, height))

    assert len(out_nodes) == total_nodes
    return out_nodes


def build_extents_btree():
    buf = bytearray(EXT_NODE_SIZE)
    struct.pack_into('>IIbbHH', buf, 0, 0, 0, K_BT_HEADER_NODE, 0, 3, 0)
    struct.pack_into(
        '>HIIIIHHIIHIBBI',
        buf,
        14,
        0,  # treeDepth
        0,  # rootNode
        0,  # leafRecords
        0,  # firstLeafNode
        0,  # lastLeafNode
        EXT_NODE_SIZE,
        10,  # maxKeyLength
        1,  # totalNodes
        0,  # freeNodes
        0,
        4096,
        0,
        0,
        K_BT_BIG_KEYS,
    )
    buf[248] = 0x80  # node 0 allocated
    struct.pack_into('>HHHH', buf, EXT_NODE_SIZE - 8, EXT_NODE_SIZE - 8, 248, 120, 14)
    return bytes(buf)


def build_hfsx(src_dir, img_path, volname, size_bytes):
    t0 = time.monotonic()
    src_dir = os.path.abspath(src_dir)
    now_mac = mac_time(time.time())
    exact_owners, rec_owners = load_owners(src_dir)

    # Walk the source tree and assign CNIDs
    next_cnid = K_HFS_FIRST_USER_ID
    dir_cnid = {'': K_HFS_ROOT_FOLDER_ID}
    # List of (type, cnid, parent_cnid, name, abs_path, rel_path, st, link_target)
    items = []
    valence = {K_HFS_ROOT_FOLDER_ID: 0}
    file_count = 0
    folder_count = 0

    for root, dirs, files in os.walk(src_dir, topdown=True, followlinks=False):
        rel_root = os.path.relpath(root, src_dir)
        if rel_root == '.':
            rel_root = ''
        parent_id = dir_cnid[rel_root]
        dirs.sort()
        files.sort()

        # os.walk puts symlinks to directories in `dirs` when followlinks=False
        real_dirs = []
        for d in dirs:
            ap = os.path.join(root, d)
            st = os.lstat(ap)
            rp = (rel_root + '/' + d) if rel_root else d
            if stat.S_ISLNK(st.st_mode):
                cnid = next_cnid
                next_cnid += 1
                target = os.readlink(ap).encode('utf-8', errors='surrogateescape')
                items.append(('link', cnid, parent_id, d, ap, '/' + rp, st, target))
                valence[parent_id] += 1
                file_count += 1
            else:
                cnid = next_cnid
                next_cnid += 1
                dir_cnid[rp] = cnid
                valence[cnid] = 0
                valence[parent_id] += 1
                folder_count += 1
                items.append(('dir', cnid, parent_id, d, ap, '/' + rp, st, None))
                real_dirs.append(d)
        dirs[:] = real_dirs

        for f in files:
            ap = os.path.join(root, f)
            st = os.lstat(ap)
            rp = (rel_root + '/' + f) if rel_root else f
            if stat.S_ISLNK(st.st_mode):
                cnid = next_cnid
                next_cnid += 1
                target = os.readlink(ap).encode('utf-8', errors='surrogateescape')
                items.append(('link', cnid, parent_id, f, ap, '/' + rp, st, target))
                valence[parent_id] += 1
                file_count += 1
            elif stat.S_ISREG(st.st_mode):
                cnid = next_cnid
                next_cnid += 1
                items.append(('file', cnid, parent_id, f, ap, '/' + rp, st, None))
                valence[parent_id] += 1
                file_count += 1
            # Skip sockets/fifos/devices if any

    # First pass: compute how many data blocks all files + symlinks need
    total_data_blocks = 0
    for kind, cnid, parent_id, name, ap, rp, st, target in items:
        if kind == 'file':
            sz = st.st_size
            total_data_blocks += (sz + BLOCK_SIZE - 1) // BLOCK_SIZE
        elif kind == 'link':
            sz = len(target)
            total_data_blocks += (sz + BLOCK_SIZE - 1) // BLOCK_SIZE

    # Build catalog entries with placeholder start_block=0 first? No, we need
    # catalog_blocks to know data_start! Notice catalog record sizes do NOT
    # depend on start_block (start_block is always uint32 inside the fixed 248B
    # file record), so we can build catalog twice or compute exact node count
    # first! Even simpler: build catalog with a dummy data_start=0 to get exact
    # cat_nodes, then compute exact data_start and build the final catalog!
    def build_entries(data_start):
        entries = []
        # Root folder record + thread
        vn_raw, vn_units = encode_hfs_name(volname)
        root_key = make_cat_key(K_HFS_ROOT_PARENT_ID, vn_raw, len(vn_units))
        root_rec = struct.pack(
            '>HHIIIIIII' 'IIBBHI' '16s16sII',
            K_HFS_FOLDER_RECORD,
            0,
            valence[K_HFS_ROOT_FOLDER_ID],
            K_HFS_ROOT_FOLDER_ID,
            now_mac, now_mac, now_mac, now_mac, 0,
            0, 0, 0, 0, 0o040755, 0,
            b'\x00' * 16, b'\x00' * 16,
            0, 0,
        )
        entries.append(((K_HFS_ROOT_PARENT_ID, vn_units), root_key, root_rec))
        root_thr_key = make_cat_key(K_HFS_ROOT_FOLDER_ID, b'', 0)
        root_thr_rec = struct.pack('>hhIH', K_HFS_FOLDER_THREAD, 0, K_HFS_ROOT_PARENT_ID, len(vn_units)) + vn_raw
        entries.append(((K_HFS_ROOT_FOLDER_ID, ()), root_thr_key, root_thr_rec))

        cur_blk = data_start
        file_layout = []  # (kind, abs_path_or_bytes, size, start_blk, n_blks)

        for kind, cnid, parent_id, name, ap, rp, st, target in items:
            n_raw, n_units = encode_hfs_name(name)
            key = make_cat_key(parent_id, n_raw, len(n_units))
            mtime = mac_time(st.st_mtime)
            ctime = mac_time(st.st_ctime)
            atime = mac_time(st.st_atime)

            if kind == 'dir':
                uid, gid, mode = resolve_owner(rp, 0o040000 | (st.st_mode & 0o7777), exact_owners, rec_owners)
                rec = struct.pack(
                    '>HHIIIIIII' 'IIBBHI' '16s16sII',
                    K_HFS_FOLDER_RECORD,
                    0,
                    valence[cnid],
                    cnid,
                    ctime, mtime, ctime, atime, 0,
                    uid, gid, 0, 0, mode, 0,
                    b'\x00' * 16, b'\x00' * 16,
                    0, 0,
                )
                entries.append(((parent_id, n_units), key, rec))
                thr_key = make_cat_key(cnid, b'', 0)
                thr_rec = struct.pack('>hhIH', K_HFS_FOLDER_THREAD, 0, parent_id, len(n_units)) + n_raw
                entries.append(((cnid, ()), thr_key, thr_rec))
            else:
                if kind == 'link':
                    sz = len(target)
                    uid, gid, mode = resolve_owner(rp, 0o120777, exact_owners, rec_owners)
                    user_info = b'slnk' + b'rhap' + b'\x00' * 8
                else:
                    sz = st.st_size
                    uid, gid, mode = resolve_owner(rp, 0o100000 | (st.st_mode & 0o7777), exact_owners, rec_owners)
                    user_info = b'\x00' * 16
                n_blks = (sz + BLOCK_SIZE - 1) // BLOCK_SIZE
                start_blk = cur_blk if n_blks > 0 else 0
                if n_blks > 0:
                    file_layout.append((kind, target if kind == 'link' else ap, sz, start_blk, n_blks))
                    cur_blk += n_blks
                data_fork = make_fork_data(sz, 0, start_blk, n_blks)
                rsrc_fork = make_fork_data(0, 0, 0, 0)
                rec = struct.pack(
                    '>HHIIIIIII' 'IIBBHI' '16s16sII',
                    K_HFS_FILE_RECORD,
                    0,
                    0,
                    cnid,
                    ctime, mtime, ctime, atime, 0,
                    uid, gid, 0, 0, mode, 0,
                    user_info, b'\x00' * 16,
                    0, 0,
                ) + data_fork + rsrc_fork
                entries.append(((parent_id, n_units), key, rec))
                thr_key = make_cat_key(cnid, b'', 0)
                thr_rec = struct.pack('>hhIH', K_HFS_FILE_THREAD, 0, parent_id, len(n_units)) + n_raw
                entries.append(((cnid, ()), thr_key, thr_rec))

        return entries, file_layout, cur_blk

    # Pass 1: measure catalog node count
    probe_entries, _, _ = build_entries(0)
    probe_nodes = build_catalog_btree(probe_entries, volname)
    cat_nodes = len(probe_nodes)
    cat_blocks = cat_nodes * (CAT_NODE_SIZE // BLOCK_SIZE)

    # Compute total volume blocks (grow if data exceeds requested size)
    min_blocks = 1 + 1 + cat_blocks + total_data_blocks + 256  # + alloc + alt header + margin
    total_blocks = max(size_bytes // BLOCK_SIZE, min_blocks)
    while True:
        alloc_bytes = (total_blocks + 7) // 8
        alloc_blocks = (alloc_bytes + BLOCK_SIZE - 1) // BLOCK_SIZE
        ext_start = 1 + alloc_blocks
        cat_start = ext_start + 1
        data_start = cat_start + cat_blocks
        data_end = data_start + total_data_blocks
        if data_end < total_blocks:
            break
        total_blocks = data_end + 1024

    vol_size = total_blocks * BLOCK_SIZE

    # Pass 2: build final catalog with real data block offsets
    final_entries, file_layout, data_end = build_entries(data_start)
    cat_nodes_bytes = build_catalog_btree(final_entries, volname)
    assert len(cat_nodes_bytes) == cat_nodes

    # Build Volume Header (512 bytes)
    free_blocks = total_blocks - data_end - 1  # -1 for alternate volume header block
    vh = struct.pack(
        '>HH17IQ32s',
        K_HFSX_SIG,
        K_HFSX_VERSION,
        K_HFS_VOL_UNMOUNTED,
        0x31302E30,  # '10.0'
        0,  # journalInfoBlock
        now_mac,
        now_mac,
        0,
        now_mac,
        file_count,
        folder_count,
        BLOCK_SIZE,
        total_blocks,
        free_blocks,
        data_end,
        65536,
        65536,
        next_cnid,
        1,  # writeCount
        1,  # encodingsBitmap
        b'\x00' * 32,
    )
    vh += make_fork_data(alloc_blocks * BLOCK_SIZE, alloc_blocks * BLOCK_SIZE, 1, alloc_blocks)
    vh += make_fork_data(EXT_NODE_SIZE, EXT_NODE_SIZE, ext_start, 1)
    vh += make_fork_data(cat_nodes * CAT_NODE_SIZE, 65536, cat_start, cat_blocks)
    vh += make_fork_data(0, 0, 0, 0)  # attributesFile
    vh += make_fork_data(0, 0, 0, 0)  # startupFile
    assert len(vh) == 512

    # Build Allocation File bitmap
    bitmap = bytearray(alloc_blocks * BLOCK_SIZE)
    full_b = data_end // 8
    rem_b = data_end % 8
    bitmap[0:full_b] = b'\xff' * full_b
    if rem_b:
        bitmap[full_b] = (0xFF << (8 - rem_b)) & 0xFF
    # Mark last block (Alternate Volume Header) as allocated
    last_blk = total_blocks - 1
    bitmap[last_blk // 8] |= 1 << (7 - (last_blk % 8))

    # Write sparse raw HFSX image
    with open(img_path, 'wb') as out:
        out.truncate(vol_size)
        # Volume Header at offset 1024
        out.seek(1024)
        out.write(vh)
        # Allocation File at block 1
        out.seek(BLOCK_SIZE)
        out.write(bitmap)
        # Extents Overflow File at ext_start
        out.seek(ext_start * BLOCK_SIZE)
        out.write(build_extents_btree())
        # Catalog File at cat_start
        out.seek(cat_start * BLOCK_SIZE)
        for node in cat_nodes_bytes:
            out.write(node)
        # File & symlink data forks
        copy_buf_size = 4 * 1024 * 1024
        for kind, src, sz, start_blk, n_blks in file_layout:
            out.seek(start_blk * BLOCK_SIZE)
            if kind == 'link':
                out.write(src)
            else:
                orig_mode = None
                try:
                    inf = open(src, 'rb')
                except PermissionError:
                    orig_mode = stat.S_IMODE(os.lstat(src).st_mode)
                    os.chmod(src, orig_mode | 0o400)
                    inf = open(src, 'rb')
                try:
                    with inf:
                        remaining = sz
                        while remaining > 0:
                            chunk = inf.read(min(copy_buf_size, remaining))
                            if not chunk:
                                break
                            out.write(chunk)
                            remaining -= len(chunk)
                finally:
                    if orig_mode is not None:
                        os.chmod(src, orig_mode)
        # Alternate Volume Header at vol_size - 1024
        out.seek(vol_size - 1024)
        out.write(vh)

    dt = time.monotonic() - t0
    print(
        f'mkhfsx: {img_path}: {file_count} files, {folder_count} dirs, '
        f'{data_end * BLOCK_SIZE / (1024 ** 3):.2f} GiB used / {vol_size / (1024 ** 3):.1f} GiB '
        f'({cat_nodes} catalog nodes) in {dt:.1f}s',
        file=sys.stderr,
    )
    return vol_size


def raw_to_udzo(img_path, dmg_path, zlib_level=1):
    """Wrap a raw disk image into a UDZO (zlib) Apple .dmg compatible with host/udif.mjs."""
    t0 = time.monotonic()
    img_size = os.path.getsize(img_path)
    if img_size % SECTOR_SIZE != 0:
        raise ValueError(f'{img_path}: size {img_size} is not a multiple of {SECTOR_SIZE}')
    total_sectors = img_size // SECTOR_SIZE
    chunk_sectors = 512  # 256 KiB per chunk
    chunk_bytes = chunk_sectors * SECTOR_SIZE
    zero_chunk = b'\x00' * chunk_bytes

    runs = []
    data_pos = 0

    with open(img_path, 'rb') as inf, open(dmg_path, 'wb') as out:
        sector = 0
        while sector < total_sectors:
            cnt = min(chunk_sectors, total_sectors - sector)
            buf = inf.read(cnt * SECTOR_SIZE)
            if (cnt == chunk_sectors and buf == zero_chunk) or (cnt < chunk_sectors and not any(buf)):
                # Coalesce adjacent zero runs
                if runs and runs[-1][0] == UDIF_T_ZERO:
                    t, s0, c0, o0, l0 = runs[-1]
                    runs[-1] = (t, s0, c0 + cnt, o0, l0)
                else:
                    runs.append((UDIF_T_ZERO, sector, cnt, 0, 0))
            else:
                packed = zlib.compress(buf, zlib_level)
                out.write(packed)
                runs.append((UDIF_T_ZLIB, sector, cnt, data_pos, len(packed)))
                data_pos += len(packed)
            sector += cnt

        # Build mish block table
        mish = bytearray(204 + (len(runs) + 1) * 40)
        struct.pack_into(
            '>4sIQQQII',
            mish,
            0,
            b'mish',
            1,
            0,
            total_sectors,
            0,
            chunk_sectors,
            0,
        )
        struct.pack_into('>I', mish, 200, len(runs) + 1)
        off = 204
        for rtype, rsec, rcnt, roff, rlen in runs:
            struct.pack_into('>IIQQQQ', mish, off, rtype, 0, rsec, rcnt, roff, rlen)
            off += 40
        struct.pack_into('>IIQQQQ', mish, off, UDIF_T_END, 0, total_sectors, 0, data_pos, 0)

        mish_b64 = base64.b64encode(mish).decode('ascii')
        lines = [mish_b64[i:i + 76] for i in range(0, len(mish_b64), 76)]
        xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
            '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
            '<plist version="1.0">\n<dict>\n'
            '<key>resource-fork</key>\n<dict>\n'
            '<key>blkx</key>\n<array>\n<dict>\n'
            '<key>Attributes</key><string>0x0050</string>\n'
            '<key>CFName</key><string>xnuroot (Apple_HFSX : 0)</string>\n'
            '<key>Data</key>\n<data>\n'
            + '\n'.join(lines)
            + '\n</data>\n'
            '<key>ID</key><string>0</string>\n'
            '<key>Name</key><string>xnuroot (Apple_HFSX : 0)</string>\n'
            '</dict>\n</array>\n</dict>\n</dict>\n</plist>\n'
        ).encode('utf-8')

        xml_off = data_pos
        xml_len = len(xml)
        out.write(xml)

        # 512-byte koly trailer
        koly = bytearray(512)
        struct.pack_into('>4sIIIQQQ', koly, 0, b'koly', 4, 512, 1, 0, 0, xml_off)
        struct.pack_into('>QQ', koly, 0xD8, xml_off, xml_len)
        struct.pack_into('>Q', koly, 0x1EC, total_sectors)
        out.write(koly)

    dmg_size = os.path.getsize(dmg_path)
    dt = time.monotonic() - t0
    print(
        f'mkudzo: {dmg_path}: {dmg_size / (1024 ** 2):.1f} MiB '
        f'({len(runs)} runs) in {dt:.1f}s',
        file=sys.stderr,
    )


def main():
    p = argparse.ArgumentParser(description='Build a Case-sensitive HFS+ image and/or UDZO .dmg')
    p.add_argument('src_dir', help='Source root directory')
    p.add_argument('out_dmg', help='Output .dmg path (or .img with --raw-only)')
    p.add_argument('--size', default='16g', help='Volume size (default: 16g)')
    p.add_argument('--volname', default='xnuroot', help='Volume name (default: xnuroot)')
    p.add_argument('--raw-only', action='store_true', help='Write raw HFSX image only (no UDZO wrap)')
    p.add_argument('--keep-raw', metavar='PATH', help='Keep intermediate raw HFSX image at PATH')
    p.add_argument('--zlib-level', type=int, default=1, help='UDZO zlib compression level (default: 1)')
    args = p.parse_args()

    size_bytes = parse_size(args.size)
    if args.raw_only:
        build_hfsx(args.src_dir, args.out_dmg, args.volname, size_bytes)
        return

    raw_path = args.keep_raw or (args.out_dmg + '.raw.tmp')
    try:
        build_hfsx(args.src_dir, raw_path, args.volname, size_bytes)
        raw_to_udzo(raw_path, args.out_dmg, zlib_level=args.zlib_level)
    finally:
        if not args.keep_raw and os.path.exists(raw_path):
            os.remove(raw_path)


if __name__ == '__main__':
    main()
