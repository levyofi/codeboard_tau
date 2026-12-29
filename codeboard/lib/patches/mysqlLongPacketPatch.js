'use strict';

/**
 * Fixes a multi-packet (> 16 MB) row parsing corruption bug in mysql@2.3.2.
 *
 * In mysql/lib/protocol/Parser.js, packets exceeding MAX_PACKET_LENGTH (16,777,215 bytes)
 * store views via `this._buffer.slice(...)` into `this._longPacketBuffers`.
 * Later calls to `Parser.prototype.append` reuse `oldBuffer.slice(0, newLength)` whenever
 * `this._offset > newLength`, which overwrites the memory backing `_longPacketBuffers`
 * and corrupts column offsets on LONGTEXT rows larger than 16 MB.
 */

var applied = false;

function applyMysqlLongPacketPatch() {
  if (applied) {
    return;
  }
  applied = true;

  var Parser = require('mysql/lib/protocol/Parser');
  if (!Parser || !Parser.prototype) {
    return;
  }

  Parser.prototype.append = function(newBuffer) {
    if (!newBuffer) {
      return;
    }

    var oldBuffer = this._buffer;
    var bytesRemaining = this._bytesRemaining();
    var newLength = bytesRemaining + newBuffer.length;

    // Never reuse oldBuffer in-place while _longPacketBuffers holds slices into it
    var canReuseOldBuffer = (this._offset > newLength) &&
      (!this._longPacketBuffers || this._longPacketBuffers.length === 0);

    var combinedBuffer = canReuseOldBuffer
      ? oldBuffer.slice(0, newLength)
      : new Buffer(newLength);

    oldBuffer.copy(combinedBuffer, 0, this._offset);
    newBuffer.copy(combinedBuffer, bytesRemaining);

    this._buffer = combinedBuffer;
    this._offset = 0;
  };
}

applyMysqlLongPacketPatch();

module.exports = applyMysqlLongPacketPatch;
