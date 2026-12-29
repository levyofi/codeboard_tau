'use strict';

/**
 * Unit tests for fileValidationSrv.js (project CSV/TXT upload security & 25MB limit).
 */

var assert = require('assert');
var fileValidationSrv = require('./lib/services/fileValidationSrv.js');

var passed = 0;
var failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS:', name);
  } catch (err) {
    failed++;
    console.error('FAIL:', name);
    console.error('  ', err && err.message ? err.message : err);
  }
}

test('default max upload size is 45 MB', function() {
  var limits = fileValidationSrv.getUploadLimits();
  assert.strictEqual(limits.maxFileSizeMB, 45);
  assert.strictEqual(limits.maxFileSizeBytes, 45 * 1024 * 1024);
});

test('accepts valid CSV file with UTF-8 Unicode and CRLF normalization', function() {
  var buf = new Buffer('name,score,note\r\nAlice,98.5,שלום\r\nBob,-12.3,ok\r\n', 'utf8');
  var res = fileValidationSrv.validateUploadedDataFile({
    filename: 'grades_2026.csv',
    mimetype: 'text/csv',
    buffer: buf
  });
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.filename, 'grades_2026.csv');
  assert.strictEqual(res.extension, '.csv');
  assert.strictEqual(res.content, 'name,score,note\nAlice,98.5,שלום\nBob,-12.3,ok\n');
});

test('accepts valid TXT file with UTF-8 BOM and strips BOM', function() {
  var bom = new Buffer([0xEF, 0xBB, 0xBF]);
  var body = new Buffer('hello\tworld\nline 2\n', 'utf8');
  var res = fileValidationSrv.validateUploadedDataFile({
    filename: 'notes.v2.txt',
    mimetype: 'text/plain; charset=utf-8',
    buffer: Buffer.concat([bom, body])
  });
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.content, 'hello\tworld\nline 2\n');
});

test('accepts CSV uploaded by Windows browser with application/vnd.ms-excel MIME', function() {
  var res = fileValidationSrv.validateUploadedDataFile({
    filename: 'data.CSV',
    mimetype: 'application/vnd.ms-excel',
    buffer: new Buffer('a,b\n1,2\n', 'utf8')
  });
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.extension, '.csv');
});

test('rejects disallowed extensions (.py, .sh, .exe, .html)', function() {
  ['main.py', 'run.sh', 'malware.exe', 'page.html', 'data.json', 'noext'].forEach(function(fn) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: fn,
      mimetype: 'text/plain',
      buffer: new Buffer('hello', 'utf8')
    });
    assert.strictEqual(res.valid, false, 'Expected rejection for ' + fn);
    assert.strictEqual(res.statusCode, 400);
  });
});

test('rejects suspicious double extensions (payload.py.txt, bad.exe.csv, xss.html.txt)', function() {
  ['payload.py.txt', 'bad.exe.csv', 'xss.html.txt', 'script.sh.csv', 'evil.js.txt'].forEach(function(fn) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: fn,
      mimetype: 'text/plain',
      buffer: new Buffer('hello', 'utf8')
    });
    assert.strictEqual(res.valid, false, 'Expected rejection for ' + fn);
    assert.strictEqual(res.statusCode, 400);
  });
});

test('rejects path traversal, dotfiles, and invalid characters in filename', function() {
  ['../evil.txt', 'dir/file.csv', 'dir\\file.txt', '.hidden.txt', 'my file.csv', 'bad;name.txt'].forEach(function(fn) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: fn,
      mimetype: 'text/plain',
      buffer: new Buffer('hello', 'utf8')
    });
    assert.strictEqual(res.valid, false, 'Expected rejection for ' + fn);
    assert.strictEqual(res.statusCode, 400);
  });
});

test('rejects disallowed MIME types', function() {
  ['text/html', 'application/x-executable', 'image/png', 'application/pdf', 'application/zip'].forEach(function(mime) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: 'data.csv',
      mimetype: mime,
      buffer: new Buffer('a,b\n1,2\n', 'utf8')
    });
    assert.strictEqual(res.valid, false, 'Expected rejection for MIME ' + mime);
  });
});

test('rejects ELF, PE/MZ, ZIP, PDF, and PNG binaries renamed to .csv/.txt', function() {
  var samples = [
    { name: 'elf.txt', buf: new Buffer([0x7F, 0x45, 0x4C, 0x46, 0x02, 0x01]) },
    { name: 'pe.csv', buf: new Buffer('MZ\x90\x00\x03\x00', 'binary') },
    { name: 'zip.txt', buf: new Buffer([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00]) },
    { name: 'doc.txt', buf: new Buffer('%PDF-1.7\n1 0 obj\n', 'utf8') },
    { name: 'img.csv', buf: new Buffer([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) }
  ];
  samples.forEach(function(s) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: s.name,
      mimetype: 'text/plain',
      buffer: s.buf
    });
    assert.strictEqual(res.valid, false, 'Expected rejection for ' + s.name);
    assert.strictEqual(res.statusCode, 400);
  });
});

test('rejects script shebang (#!) at start or after UTF-8 BOM', function() {
  var res1 = fileValidationSrv.validateUploadedDataFile({
    filename: 'not_a_script.txt',
    mimetype: 'text/plain',
    buffer: new Buffer('#!/bin/bash\necho pwned\n', 'utf8')
  });
  assert.strictEqual(res1.valid, false);

  var bomShebang = Buffer.concat([
    new Buffer([0xEF, 0xBB, 0xBF]),
    new Buffer('#!/usr/bin/env python3\nimport os\n', 'utf8')
  ]);
  var res2 = fileValidationSrv.validateUploadedDataFile({
    filename: 'bom_script.txt',
    mimetype: 'text/plain',
    buffer: bomShebang
  });
  assert.strictEqual(res2.valid, false);
});

test('rejects null bytes and disallowed control/escape characters', function() {
  var resNull = fileValidationSrv.validateUploadedDataFile({
    filename: 'data.csv',
    mimetype: 'text/csv',
    buffer: new Buffer([0x61, 0x2C, 0x62, 0x00, 0x63])
  });
  assert.strictEqual(resNull.valid, false);

  var resAnsi = fileValidationSrv.validateUploadedDataFile({
    filename: 'ansi.txt',
    mimetype: 'text/plain',
    buffer: new Buffer('hello \x1b[31mred\x1b[0m\n', 'utf8')
  });
  assert.strictEqual(resAnsi.valid, false);
});

test('rejects invalid UTF-8 byte sequences (overlong, surrogate, invalid lead)', function() {
  var badBuffers = [
    new Buffer([0xC0, 0xAF]),             // overlong '/'
    new Buffer([0xED, 0xA0, 0x80]),       // UTF-16 surrogate
    new Buffer([0xFF, 0xFE, 0x61, 0x62]), // UTF-16 BOM / invalid UTF-8
    new Buffer([0xE2, 0x82])              // truncated 3-byte sequence
  ];
  badBuffers.forEach(function(buf, idx) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: 'bad_' + idx + '.txt',
      mimetype: 'text/plain',
      buffer: buf
    });
    assert.strictEqual(res.valid, false, 'Expected invalid UTF-8 rejection for case ' + idx);
  });
});

test('enforces max file size limit (413 when exceeded)', function() {
  var maxBytes = 1024; // 1 KB custom override for fast unit test
  var okBuf = new Buffer(1024);
  okBuf.fill(0x61); // 'a'
  var okRes = fileValidationSrv.validateUploadedDataFile({
    filename: 'exact.txt',
    mimetype: 'text/plain',
    buffer: okBuf,
    maxBytes: maxBytes
  });
  assert.strictEqual(okRes.valid, true);

  var bigBuf = new Buffer(1025);
  bigBuf.fill(0x61);
  var bigRes = fileValidationSrv.validateUploadedDataFile({
    filename: 'toobig.txt',
    mimetype: 'text/plain',
    buffer: bigBuf,
    maxBytes: maxBytes
  });
  assert.strictEqual(bigRes.valid, false);
  assert.strictEqual(bigRes.statusCode, 413);
});

test('accepts valid PNG image and encodes/decodes binary Data URI cleanly', function() {
  // Minimal valid 1x1 RGBA PNG header + IHDR + IDAT + IEND
  var validPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  var res = fileValidationSrv.validateUploadedDataFile({
    filename: 'sample_img.PNG',
    mimetype: 'image/png',
    buffer: validPng
  });
  assert.strictEqual(res.valid, true);
  assert.strictEqual(res.isBinary, true);
  assert.strictEqual(res.extension, '.png');
  assert.strictEqual(res.mimeType, 'image/png');
  assert.strictEqual(res.byteLength, validPng.length);
  assert.ok(res.content.indexOf('data:image/png;base64,') === 0);

  var decoded = fileValidationSrv.decodeBinaryImageContent(res.filename, res.content);
  assert.ok(Buffer.isBuffer(decoded));
  assert.strictEqual(decoded.toString('hex'), validPng.toString('hex'));
});

test('accepts valid JPEG (.jpg and .jpeg) and encodes/decodes binary Data URI cleanly', function() {
  var validJpg = Buffer.from([
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9
  ]);

  ['photo.jpg', 'picture.JPEG'].forEach(function(fn) {
    var res = fileValidationSrv.validateUploadedDataFile({
      filename: fn,
      mimetype: 'image/jpeg',
      buffer: validJpg
    });
    assert.strictEqual(res.valid, true, 'Expected valid JPEG for ' + fn);
    assert.strictEqual(res.isBinary, true);
    assert.strictEqual(res.mimeType, 'image/jpeg');
    assert.ok(res.content.indexOf('data:image/jpeg;base64,') === 0);

    var decoded = fileValidationSrv.decodeBinaryImageContent(res.filename, res.content);
    assert.ok(Buffer.isBuffer(decoded));
    assert.strictEqual(decoded.toString('hex'), validJpg.toString('hex'));
  });
});

test('rejects spoofed/invalid PNG and JPEG payloads, mismatched MIMEs, and disallowed image formats (.svg, .gif)', function() {
  // Valid PNG bytes uploaded with .jpg extension must fail JPEG check
  var validPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
    'hex'
  );
  var pngAsJpg = fileValidationSrv.validateUploadedDataFile({
    filename: 'fake.jpg',
    mimetype: 'image/jpeg',
    buffer: validPng
  });
  assert.strictEqual(pngAsJpg.valid, false);
  assert.strictEqual(pngAsJpg.statusCode, 400);

  // Zero-dimension PNG header rejected
  var zeroDimPng = Buffer.from(
    '89504e470d0a1a0a0000000d494844520000000000000001080600000000000000',
    'hex'
  );
  assert.strictEqual(fileValidationSrv.validateUploadedDataFile({
    filename: 'zero.png',
    mimetype: 'image/png',
    buffer: zeroDimPng
  }).valid, false);

  // HTML/JS disguised as .png rejected
  assert.strictEqual(fileValidationSrv.validateUploadedDataFile({
    filename: 'xss.png',
    mimetype: 'image/png',
    buffer: Buffer.from('<script>alert(1)</script>', 'utf8')
  }).valid, false);

  // JPEG without EOI marker rejected
  assert.strictEqual(fileValidationSrv.validateUploadedDataFile({
    filename: 'truncated.jpg',
    mimetype: 'image/jpeg',
    buffer: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01])
  }).valid, false);

  // Text MIME with .png or PNG MIME with .jpg rejected
  assert.strictEqual(fileValidationSrv.validateUploadedDataFile({
    filename: 'wrongmime.png',
    mimetype: 'text/html',
    buffer: validPng
  }).valid, false);

  // Disallowed image types and double extensions rejected
  ['vector.svg', 'anim.gif', 'payload.py.png', 'xss.html.jpg'].forEach(function(fn) {
    assert.strictEqual(fileValidationSrv.validateUploadedDataFile({
      filename: fn,
      mimetype: 'image/png',
      buffer: validPng
    }).valid, false, 'Expected rejection for ' + fn);
  });
});

console.log('\nSummary: ' + passed + ' passed, ' + failed + ' failed.');
if (failed > 0) {
  process.exit(1);
}
