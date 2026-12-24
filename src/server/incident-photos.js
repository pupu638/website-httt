const fs = require('./persistent-fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR = process.env.AGV_INCIDENT_PHOTO_DIR || path.resolve(__dirname, '../../data/history/incident-images');
const MAX_BYTES = 2 * 1024 * 1024;
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };

function decode({ filename, mime_type: mime, data_base64: encoded } = {}) {
  const name = String(filename || '').trim();
  if (!name || name.length > 150 || /[\\/\x00-\x1f]/.test(name)) fail('Tên ảnh không hợp lệ.');
  if (typeof encoded !== 'string' || !encoded || encoded.length > Math.ceil(MAX_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    fail('Ảnh phải là base64 hợp lệ, tối đa 2 MB.');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES) fail('Ảnh tối đa 2 MB.');
  const type = bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
    : bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
      : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null;
  if (!type || type !== mime) fail('Chỉ nhận JPEG, PNG hoặc WebP; nội dung ảnh phải khớp loại file.');
  if (type === 'image/jpeg' && (bytes.length < 8 || !bytes.subarray(-2).equals(Buffer.from([0xff, 0xd9]))))
    fail('Ảnh JPEG không hoàn chỉnh.');
  if (type === 'image/png' && (bytes.length < 45 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND'))
    fail('Ảnh PNG không hoàn chỉnh.');
  if (type === 'image/webp' && (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length ||
    !['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))))
    fail('Ảnh WebP không hoàn chỉnh.');
  return { name, bytes, type };
}
function save(input) {
  const { name, bytes, type } = decode(input);
  const id = crypto.randomUUID(), extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[type];
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, id + extension), bytes, { flag: 'wx' });
  return { id, filename: name, stored_name: id + extension, mime_type: type, size_bytes: bytes.length };
}
function remove(photo) { fs.rmSync(path.join(DIR, photo.stored_name), { force: true }); }
function read(photo) {
  if (!photo || !/^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(photo.stored_name || '')) return null;
  return fs.readFileSync(path.join(DIR, photo.stored_name));
}
module.exports = { save, remove, read };
