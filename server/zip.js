'use strict';

// Just enough zip to read one file of a .newera project and to swap it, leaving the rest as it is.

const zlib = require('zlib');

function directory(zip) {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('not a zip file');
  const start = zip.readUInt32LE(end + 16);
  const entries = [];
  for (let at = start, n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const size = 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const record = zip.subarray(at, at + size);
    entries.push({ name: record.toString('utf8', 46, 46 + record.readUInt16LE(28)), record });
    at += size;
  }
  return { start, end, entries };
}

function find(entries, name) {
  const entry = entries.find(e => e.name === name);
  if (!entry) throw new Error(`no ${name} in the project file`);
  return entry;
}

function readEntry(zip, name) {
  const { record } = find(directory(zip).entries, name);
  const at = record.readUInt32LE(42);
  const from = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const data = zip.subarray(from, from + record.readUInt32LE(20));
  return record.readUInt16LE(10) === 0 ? data : zlib.inflateRawSync(data);
}

/** The new content goes after the old files, and the directory points to it. */
function replaceEntry(zip, name, content) {
  const { start, end, entries } = directory(zip);
  const old = find(entries, name);
  const data = zlib.deflateRawSync(content);
  const file = Buffer.from(name);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);              // deflate
  local.writeUInt16LE(0x21, 12);          // 1980-01-01
  local.writeUInt32LE(zlib.crc32(content), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(file.length, 26);

  const record = Buffer.concat([Buffer.alloc(46), file]);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE(20, 4);
  local.copy(record, 6, 4, 28);           // the same fields, two bytes further on
  record.writeUInt32LE(start, 42);

  const records = Buffer.concat(entries.map(e => (e === old ? record : e.record)));
  const tail = Buffer.from(zip.subarray(end, end + 22));
  tail.writeUInt32LE(records.length, 12);
  tail.writeUInt32LE(start + local.length + file.length + data.length, 16);
  tail.writeUInt16LE(0, 20);
  return Buffer.concat([zip.subarray(0, start), local, file, data, records, tail]);
}

module.exports = { readEntry, replaceEntry };
