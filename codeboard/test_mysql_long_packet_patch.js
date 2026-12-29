'use strict';

/**
 * Regression test for mysqlLongPacketPatch.js (>16 MB multi-packet row parsing in mysql@2.3.2).
 */

var assert = require('assert');
require('./lib/patches/mysqlLongPacketPatch');
var Parser = require('mysql/lib/protocol/Parser');

var MAX_PACKET_LENGTH = Math.pow(2, 24) - 1; // 16,777,215 bytes

function makePacketHeader(len, seq) {
  var hdr = new Buffer(4);
  hdr[0] = len & 0xff;
  hdr[1] = (len >>> 8) & 0xff;
  hdr[2] = (len >>> 16) & 0xff;
  hdr[3] = seq & 0xff;
  return hdr;
}

// Build a synthetic >34 MB multi-packet payload (2 full 16MB packets + final ~1MB packet)
var part1Len = MAX_PACKET_LENGTH;
var part2Len = MAX_PACKET_LENGTH;
var part3Len = 1024 * 1024;
var totalPayloadLen = part1Len + part2Len + part3Len;

var rawPayload = new Buffer(totalPayloadLen);
rawPayload.fill(0x41); // 'A'
rawPayload.write('START_MARKER_', 0, 'ascii');
rawPayload.write('_END_MARKER', totalPayloadLen - 11, 'ascii');

var capturedPacket = null;
var parser = new Parser({
  onPacket: function() {
    capturedPacket = parser.parseBuffer(parser._packetEnd - parser._offset);
  }
});

// Feed packet 0 (16MB - 1) in 64KB chunks, then packet 1 (16MB - 1), then packet 2 (1MB)
// This reproduces the exact condition where oldBuffer.slice() in _longPacketBuffers was
// previously overwritten by Parser.prototype.append().
function feedPacket(sliceBuf, seq) {
  parser.write(makePacketHeader(sliceBuf.length, seq));
  var chunkSize = 65536;
  for (var off = 0; off < sliceBuf.length; off += chunkSize) {
    parser.write(sliceBuf.slice(off, Math.min(off + chunkSize, sliceBuf.length)));
  }
}

feedPacket(rawPayload.slice(0, part1Len), 0);
feedPacket(rawPayload.slice(part1Len, part1Len + part2Len), 1);
feedPacket(rawPayload.slice(part1Len + part2Len), 2);

assert(capturedPacket !== null, 'Expected multi-packet payload to be parsed');
assert.strictEqual(capturedPacket.length, totalPayloadLen, 'Parsed payload length mismatch');
assert.strictEqual(capturedPacket.slice(0, 13).toString('ascii'), 'START_MARKER_', 'Start of packet 0 was corrupted');
assert.strictEqual(capturedPacket.slice(part1Len - 4, part1Len + 4).toString('ascii'), 'AAAAAAAA', 'Packet boundary 0/1 corrupted');
assert.strictEqual(capturedPacket.slice(totalPayloadLen - 11).toString('ascii'), '_END_MARKER', 'End of packet 2 was corrupted');

console.log('PASS: multi-packet (>34 MB) mysql Parser test passed without corruption.');
