/**
 * 零依赖纯 Node.js ZIP / EPUB3 读写器。
 * 支持 Store / Deflate、UTF-8 文件名、Central Directory 随机读取，
 * 以及严格符合 EPUB3 规范的打包（mimetype 作为首个未压缩条目，无扩展字段）。
 */

'use strict';

const fs = require('fs');
const zlib = require('zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function decodeZipName(nameBuf, flags) {
  if (flags & 0x0800) return nameBuf.toString('utf8');
  const utf8 = nameBuf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gb18030').decode(nameBuf);
  } catch (e) {
    return utf8;
  }
}

function findEocd(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

class ZipArchive {
  constructor(buffer) {
    if (!Buffer.isBuffer(buffer)) throw new Error('ZipArchive 需要 Buffer 输入');
    this.buf = buffer;
    this.entries = [];
    this.byName = new Map();
    this.byLower = new Map();
    this._parse();
  }

  _parse() {
    const buf = this.buf;
    if (buf.length < 22) throw new Error('无效的 ZIP 文件（长度不足）');
    const eocdOffset = findEocd(buf);
    if (eocdOffset < 0) throw new Error('无效的 ZIP 文件（缺少目录尾记录）');

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);

    if (cdOffset + cdSize > buf.length) {
      throw new Error('ZIP 中央目录越界');
    }

    let pos = cdOffset;
    const end = cdOffset + cdSize;
    let count = 0;

    while (pos + 46 <= end && count < totalEntries + 1024) {
      if (buf.readUInt32LE(pos) !== SIG_CENTRAL) break;
      const flags = buf.readUInt16LE(pos + 8);
      const method = buf.readUInt16LE(pos + 10);
      const crc = buf.readUInt32LE(pos + 16);
      const compressedSize = buf.readUInt32LE(pos + 20);
      const uncompressedSize = buf.readUInt32LE(pos + 24);
      const nameLen = buf.readUInt16LE(pos + 28);
      const extraLen = buf.readUInt16LE(pos + 30);
      const commentLen = buf.readUInt16LE(pos + 32);
      const localHeaderOffset = buf.readUInt32LE(pos + 42);

      const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen);
      const name = decodeZipName(nameBuf, flags).replace(/\\/g, '/');

      const entry = {
        name,
        isDirectory: name.endsWith('/'),
        flags,
        method,
        crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset
      };
      this.entries.push(entry);
      this.byName.set(name, entry);
      this.byLower.set(name.toLowerCase(), entry);

      pos += 46 + nameLen + extraLen + commentLen;
      count += 1;
    }
  }

  list() {
    return this.entries.slice();
  }

  getEntry(name) {
    const norm = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return this.byName.get(norm) || this.byLower.get(norm.toLowerCase()) || null;
  }

  has(name) {
    return !!this.getEntry(name);
  }

  readEntry(entryOrName) {
    const entry = typeof entryOrName === 'string' ? this.getEntry(entryOrName) : entryOrName;
    if (!entry) return null;
    if (entry.isDirectory) return Buffer.alloc(0);

    const buf = this.buf;
    const off = entry.localHeaderOffset;
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== SIG_LOCAL) {
      throw new Error(`ZIP 条目头损坏：${entry.name}`);
    }
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目数据截断：${entry.name}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) return Buffer.from(compressed);
    if (entry.method === 8) return zlib.inflateRawSync(compressed);
    throw new Error(`不支持的 ZIP 压缩方式 (${entry.method})：${entry.name}`);
  }

  readText(name, encoding = 'utf8') {
    const data = this.readEntry(name);
    if (!data) return '';
    return data.toString(encoding);
  }
}

function openZip(filePathOrBuffer) {
  const buf = Buffer.isBuffer(filePathOrBuffer)
    ? filePathOrBuffer
    : fs.readFileSync(filePathOrBuffer);
  return new ZipArchive(buf);
}

/**
 * 构造标准 ZIP Buffer。entries: [{ name, data: Buffer | string, store?: boolean, rawFlags?: number }]
 */
function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const list = entries || [];

  for (const item of list) {
    const name = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data || ''), 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    let method = item.store ? 0 : 8;
    let body = data;
    if (method === 8) {
      const deflated = zlib.deflateRawSync(data, { level: 6 });
      if (deflated.length < data.length) body = deflated;
      else method = 0;
    }

    const flags = item.rawFlags !== undefined ? item.rawFlags : 0x0800;
    const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, body);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(SIG_CENTRAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(dosDate, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...parts, ...central, eocd]);
}

/**
 * 按 EPUB3 OCF 规范打包：
 * 1) mimetype 必须是第一个条目，未压缩 (method=0)，flags=0，无 extra 字段，精确内容 "application/epub+zip"
 * 2) 其余条目去除重复的 mimetype 后正常压缩写入
 */
function buildEpubZip(entries) {
  const rest = [];
  for (const item of entries || []) {
    const name = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name || name === 'mimetype') continue;
    rest.push({ name, data: item.data, store: !!item.store });
  }
  const ordered = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true, rawFlags: 0 },
    ...rest
  ];
  return buildZip(ordered);
}

module.exports = {
  ZipArchive,
  openZip,
  buildZip,
  buildEpubZip,
  crc32
};
