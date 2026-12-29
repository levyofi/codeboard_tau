'use strict';

/**
 * Security validation service for uploaded project data and image files (.csv / .txt / .png / .jpg / .jpeg).
 * Enforces filename sanitization, extension allowlist, MIME type checks,
 * magic-byte / binary detection, shebang rejection, strict RFC 3629 UTF-8
 * validation for text files, PNG/JPEG header validation for images, and configurable size limits.
 */

var path = require('path'),
  config = require('../config/config.js');

var DEFAULT_MAX_FILE_SIZE_MB = 45;
var DEFAULT_ALLOWED_EXTENSIONS = ['.csv', '.txt', '.png', '.jpg', '.jpeg'];
var IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg'];
var MAX_FILENAME_LENGTH = 128;

// Matches Codeboard's IDE filename policy (see ideNodeActionCtrl.js)
var VALID_FILENAME_REGEX = /^[0-9a-zA-Z\-_\.]+$/;

// Executable / script / archive / web extensions blocked as penultimate double-extensions (e.g. "payload.py.txt")
var BLOCKED_DOUBLE_EXTENSIONS = [
  'py', 'sh', 'bash', 'zsh', 'exe', 'bat', 'cmd', 'com', 'msi', 'ps1',
  'js', 'mjs', 'cjs', 'php', 'phtml', 'html', 'htm', 'xhtml', 'svg',
  'jar', 'class', 'war', 'dll', 'so', 'dylib', 'bin', 'elf', 'o',
  'zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar', 'rb', 'pl', 'cgi',
  'vbs', 'wsf', 'scr', 'pif', 'hta', 'lnk'
];

// Advisory MIME allowlists keyed by file category (content inspection is authoritative)
var ALLOWED_TEXT_MIME_TYPES = {
  '': true,
  'text/plain': true,
  'text/csv': true,
  'application/csv': true,
  'text/comma-separated-values': true,
  'application/vnd.ms-excel': true,
  'application/octet-stream': true
};

var ALLOWED_PNG_MIME_TYPES = {
  '': true,
  'image/png': true,
  'image/x-png': true,
  'application/octet-stream': true
};

var ALLOWED_JPEG_MIME_TYPES = {
  '': true,
  'image/jpeg': true,
  'image/jpg': true,
  'image/pjpeg': true,
  'application/octet-stream': true
};

var PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
var PNG_IHDR = [0x49, 0x48, 0x44, 0x52];
var IMAGE_DATA_URI_REGEX = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/;

// Known dangerous binary / archive / executable / media / document magic headers (for text files)
var DANGEROUS_MAGIC_SIGNATURES = [
  { name: 'ELF executable', bytes: [0x7F, 0x45, 0x4C, 0x46] },
  { name: 'PE/MZ executable', bytes: [0x4D, 0x5A] },
  { name: 'Mach-O executable', bytes: [0xFE, 0xED, 0xFA, 0xCE] },
  { name: 'Mach-O 64-bit executable', bytes: [0xFE, 0xED, 0xFA, 0xCF] },
  { name: 'Mach-O executable (LE)', bytes: [0xCE, 0xFA, 0xED, 0xFE] },
  { name: 'Mach-O 64-bit executable (LE)', bytes: [0xCF, 0xFA, 0xED, 0xFE] },
  { name: 'Mach-O/Java class', bytes: [0xCA, 0xFE, 0xBA, 0xBE] },
  { name: 'ZIP/Office archive', bytes: [0x50, 0x4B, 0x03, 0x04] },
  { name: 'ZIP empty archive', bytes: [0x50, 0x4B, 0x05, 0x06] },
  { name: 'GZIP archive', bytes: [0x1F, 0x8B] },
  { name: 'BZIP2 archive', bytes: [0x42, 0x5A, 0x68] },
  { name: 'XZ archive', bytes: [0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00] },
  { name: '7z archive', bytes: [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C] },
  { name: 'RAR archive', bytes: [0x52, 0x61, 0x72, 0x21] },
  { name: 'PDF document', bytes: [0x25, 0x50, 0x44, 0x46, 0x2D] },
  { name: 'PNG image', bytes: [0x89, 0x50, 0x4E, 0x47] },
  { name: 'JPEG image', bytes: [0xFF, 0xD8, 0xFF] },
  { name: 'GIF87a image', bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { name: 'GIF89a image', bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { name: 'RIFF/WebP/AVI binary', bytes: [0x52, 0x49, 0x46, 0x46] },
  { name: 'WebAssembly binary', bytes: [0x00, 0x61, 0x73, 0x6D] },
  { name: 'SQLite database', bytes: [0x53, 0x51, 0x4C, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6F, 0x72, 0x6D, 0x61, 0x74, 0x20, 0x33] },
  { name: 'RTF document', bytes: [0x7B, 0x5C, 0x72, 0x74, 0x66] }
];


/**
 * Returns the configured maximum upload size in MB and bytes.
 */
var getUploadLimits = function() {
  var maxMB = (config.upload && config.upload.maxProjectDataFileSizeMB)
    ? Number(config.upload.maxProjectDataFileSizeMB)
    : DEFAULT_MAX_FILE_SIZE_MB;

  if (!maxMB || isNaN(maxMB) || maxMB <= 0) {
    maxMB = DEFAULT_MAX_FILE_SIZE_MB;
  }

  var allowedExtensions = (config.upload && Array.isArray(config.upload.allowedProjectDataExtensions))
    ? config.upload.allowedProjectDataExtensions
    : DEFAULT_ALLOWED_EXTENSIONS;

  return {
    maxFileSizeMB: maxMB,
    maxFileSizeBytes: Math.floor(maxMB * 1024 * 1024),
    allowedExtensions: allowedExtensions
  };
};


/**
 * Validates and sanitizes an uploaded filename.
 * @param {string} rawFilename
 * @returns {{valid: boolean, filename?: string, extension?: string, message?: string}}
 */
var validateFilename = function(rawFilename) {
  if (typeof rawFilename !== 'string' || rawFilename.trim().length === 0) {
    return { valid: false, message: 'Filename is required.' };
  }

  var trimmed = rawFilename.trim();

  // Reject null bytes or any path separators / traversal sequences
  if (trimmed.indexOf('\0') !== -1 ||
      trimmed.indexOf('/') !== -1 ||
      trimmed.indexOf('\\') !== -1 ||
      trimmed.indexOf('..') !== -1) {
    return { valid: false, message: 'Invalid filename: path separators and traversal sequences are not allowed.' };
  }

  if (trimmed.length > MAX_FILENAME_LENGTH) {
    return { valid: false, message: 'Filename is too long (max ' + MAX_FILENAME_LENGTH + ' characters).' };
  }

  if (trimmed.charAt(0) === '.') {
    return { valid: false, message: 'Hidden filenames starting with a dot are not allowed.' };
  }

  if (!VALID_FILENAME_REGEX.test(trimmed)) {
    return {
      valid: false,
      message: "Filename may only contain letters (a-Z), digits (0-9), '.', '-', and '_'."
    };
  }

  var limits = getUploadLimits();
  var ext = path.extname(trimmed).toLowerCase();
  if (limits.allowedExtensions.indexOf(ext) === -1) {
    return {
      valid: false,
      message: 'Only ' + limits.allowedExtensions.join(' and ') + ' files are allowed.'
    };
  }

  // Must have a non-empty base name before the extension
  var baseName = trimmed.slice(0, trimmed.length - ext.length);
  if (!baseName || baseName.replace(/\./g, '').length === 0) {
    return { valid: false, message: 'Filename must include a valid name before the extension.' };
  }

  // Reject suspicious double-extensions like "script.py.txt" or "malware.exe.csv"
  var parts = trimmed.toLowerCase().split('.');
  if (parts.length >= 3) {
    var penultimate = parts[parts.length - 2];
    if (BLOCKED_DOUBLE_EXTENSIONS.indexOf(penultimate) !== -1) {
      return {
        valid: false,
        message: 'Filename contains a disallowed double extension (.' + penultimate + ext + ').'
      };
    }
  }

  return {
    valid: true,
    filename: trimmed,
    extension: ext
  };
};


/**
 * Returns true if the filename or extension is a supported binary image format (.png, .jpg, .jpeg).
 * @param {string} filenameOrExt
 * @returns {boolean}
 */
var isBinaryImageExtension = function(filenameOrExt) {
  if (typeof filenameOrExt !== 'string' || !filenameOrExt) {
    return false;
  }
  var lower = filenameOrExt.trim().toLowerCase();
  var ext = lower.charAt(0) === '.' && lower.indexOf('/', 1) === -1 && lower.indexOf('.', 1) === -1
    ? lower
    : path.extname(lower);
  return IMAGE_EXTENSIONS.indexOf(ext) !== -1;
};


/**
 * Maps a binary image extension (.png, .jpg, .jpeg) to its canonical MIME type.
 * @param {string} ext
 * @returns {string|null}
 */
var getCanonicalImageMimeType = function(ext) {
  if (typeof ext !== 'string') return null;
  var lower = ext.trim().toLowerCase();
  if (lower === '.png') return 'image/png';
  if (lower === '.jpg' || lower === '.jpeg') return 'image/jpeg';
  return null;
};


/**
 * Encodes a binary image Buffer as a canonical base64 Data URI for text column storage.
 * @param {string} ext
 * @param {Buffer} buffer
 * @returns {string}
 */
var encodeBinaryImageContent = function(ext, buffer) {
  var mimeType = getCanonicalImageMimeType(ext);
  if (!mimeType) {
    throw new Error('Unsupported binary image extension: ' + ext);
  }
  return 'data:' + mimeType + ';base64,' + buffer.toString('base64');
};


/**
 * Decodes a base64 Data URI back to a Buffer when filename is an image extension.
 * Returns null when content is not a matching image Data URI.
 * @param {string} filename
 * @param {string} content
 * @returns {Buffer|null}
 */
var decodeBinaryImageContent = function(filename, content) {
  if (typeof content !== 'string' || !isBinaryImageExtension(filename)) {
    return null;
  }
  var match = IMAGE_DATA_URI_REGEX.exec(content);
  if (!match) {
    return null;
  }
  return Buffer.from(match[2], 'base64');
};


/**
 * Validates the advisory MIME type sent by the client.
 * @param {string} mimetype
 * @param {string} [extension]
 * @returns {{valid: boolean, message?: string}}
 */
var validateMimeType = function(mimetype, extension) {
  var normalized = '';
  if (typeof mimetype === 'string') {
    normalized = mimetype.split(';')[0].trim().toLowerCase();
  }

  var allowMap = ALLOWED_TEXT_MIME_TYPES;
  var allowedDesc = 'plain text and CSV';
  var extLower = typeof extension === 'string' ? extension.toLowerCase() : '';
  if (extLower === '.png') {
    allowMap = ALLOWED_PNG_MIME_TYPES;
    allowedDesc = 'PNG image';
  } else if (extLower === '.jpg' || extLower === '.jpeg') {
    allowMap = ALLOWED_JPEG_MIME_TYPES;
    allowedDesc = 'JPEG image';
  }

  if (!allowMap[normalized]) {
    return {
      valid: false,
      message: 'Unsupported file MIME type: ' + normalized + '. Only ' + allowedDesc + ' files are allowed for this extension.'
    };
  }

  return { valid: true };
};


/**
 * Validates that a buffer has a genuine PNG signature and valid non-zero IHDR dimensions.
 * @param {Buffer} buffer
 * @returns {{valid: boolean, message?: string}}
 */
var validatePngBuffer = function(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) {
    return { valid: false, message: 'File is not a valid PNG image (too short).' };
  }

  for (var i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) {
      return { valid: false, message: 'File is not a valid PNG image (invalid signature).' };
    }
  }

  for (var j = 0; j < PNG_IHDR.length; j++) {
    if (buffer[12 + j] !== PNG_IHDR[j]) {
      return { valid: false, message: 'File is not a valid PNG image (missing IHDR header).' };
    }
  }

  var width = buffer.readUInt32BE(16);
  var height = buffer.readUInt32BE(20);
  if (!width || !height) {
    return { valid: false, message: 'File is not a valid PNG image (invalid dimensions).' };
  }

  return { valid: true };
};


/**
 * Validates that a buffer has genuine JPEG SOI/EOI markers.
 * @param {Buffer} buffer
 * @returns {{valid: boolean, message?: string}}
 */
var validateJpegBuffer = function(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return { valid: false, message: 'File is not a valid JPEG image (too short).' };
  }

  if (buffer[0] !== 0xFF || buffer[1] !== 0xD8 || buffer[2] !== 0xFF || buffer[3] < 0xC0 || buffer[3] === 0xFF) {
    return { valid: false, message: 'File is not a valid JPEG image (invalid header).' };
  }

  if (buffer.indexOf(Buffer.from([0xFF, 0xD9])) === -1) {
    return { valid: false, message: 'File is not a valid JPEG image (missing end-of-image marker).' };
  }

  return { valid: true };
};


/**
 * Checks whether a buffer starts with any known dangerous magic signature or script shebang.
 * @param {Buffer} buffer
 * @param {number} offset
 * @returns {string|null} name of detected signature, or null if clean
 */
var detectDangerousSignature = function(buffer, offset) {
  var start = offset || 0;
  var len = buffer.length - start;
  if (len <= 0) {
    return null;
  }

  // Reject script shebangs (#!) at the start of the file
  if (len >= 2 && buffer[start] === 0x23 && buffer[start + 1] === 0x21) {
    return 'executable script shebang (#!)';
  }

  for (var i = 0; i < DANGEROUS_MAGIC_SIGNATURES.length; i++) {
    var sig = DANGEROUS_MAGIC_SIGNATURES[i];
    if (len >= sig.bytes.length) {
      var match = true;
      for (var j = 0; j < sig.bytes.length; j++) {
        if (buffer[start + j] !== sig.bytes[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        return sig.name;
      }
    }
  }

  return null;
};


/**
 * Single-pass RFC 3629 strict UTF-8 and safe-text validator.
 * Rejects null bytes, disallowed C0 control chars / DEL, and invalid UTF-8 sequences.
 * @param {Buffer} buffer
 * @returns {{valid: boolean, hasBom?: boolean, message?: string}}
 */
var validateUtf8TextBuffer = function(buffer) {
  var len = buffer.length;
  var i = 0;
  var hasBom = false;

  // Allow and note UTF-8 BOM (EF BB BF) at offset 0
  if (len >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    hasBom = true;
    i = 3;
  }

  while (i < len) {
    var b0 = buffer[i];

    // Fast path: ASCII (0x00..0x7F)
    if (b0 <= 0x7F) {
      if (b0 === 0x00) {
        return { valid: false, message: 'File appears to be binary (contains null bytes).' };
      }
      // Allow standard whitespace controls: \t (0x09), \n (0x0A), \r (0x0D)
      if ((b0 < 0x20 && b0 !== 0x09 && b0 !== 0x0A && b0 !== 0x0D) || b0 === 0x7F) {
        return { valid: false, message: 'File contains disallowed binary/control characters.' };
      }
      i += 1;
      continue;
    }

    // 2-byte UTF-8: C2..DF, 80..BF
    if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (i + 1 >= len) {
        return { valid: false, message: 'File is not valid UTF-8 text (truncated sequence).' };
      }
      var b1 = buffer[i + 1];
      if ((b1 & 0xC0) !== 0x80) {
        return { valid: false, message: 'File is not valid UTF-8 text.' };
      }
      i += 2;
      continue;
    }

    // 3-byte UTF-8: E0..EF
    if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (i + 2 >= len) {
        return { valid: false, message: 'File is not valid UTF-8 text (truncated sequence).' };
      }
      var c1 = buffer[i + 1];
      var c2 = buffer[i + 2];
      if ((c2 & 0xC0) !== 0x80) {
        return { valid: false, message: 'File is not valid UTF-8 text.' };
      }
      if (b0 === 0xE0) {
        if (c1 < 0xA0 || c1 > 0xBF) {
          return { valid: false, message: 'File is not valid UTF-8 text (overlong sequence).' };
        }
      } else if (b0 === 0xED) {
        if (c1 < 0x80 || c1 > 0x9F) {
          return { valid: false, message: 'File is not valid UTF-8 text (invalid surrogate).' };
        }
      } else {
        if ((c1 & 0xC0) !== 0x80) {
          return { valid: false, message: 'File is not valid UTF-8 text.' };
        }
      }
      i += 3;
      continue;
    }

    // 4-byte UTF-8: F0..F4
    if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (i + 3 >= len) {
        return { valid: false, message: 'File is not valid UTF-8 text (truncated sequence).' };
      }
      var d1 = buffer[i + 1];
      var d2 = buffer[i + 2];
      var d3 = buffer[i + 3];
      if ((d2 & 0xC0) !== 0x80 || (d3 & 0xC0) !== 0x80) {
        return { valid: false, message: 'File is not valid UTF-8 text.' };
      }
      if (b0 === 0xF0) {
        if (d1 < 0x90 || d1 > 0xBF) {
          return { valid: false, message: 'File is not valid UTF-8 text (overlong sequence).' };
        }
      } else if (b0 === 0xF4) {
        if (d1 < 0x80 || d1 > 0x8F) {
          return { valid: false, message: 'File is not valid UTF-8 text (out of range).' };
        }
      } else {
        if ((d1 & 0xC0) !== 0x80) {
          return { valid: false, message: 'File is not valid UTF-8 text.' };
        }
      }
      i += 4;
      continue;
    }

    // Any other lead byte (80..C1, F5..FF) is invalid UTF-8
    return { valid: false, message: 'File is not valid UTF-8 text.' };
  }

  return { valid: true, hasBom: hasBom };
};


/**
 * Full validation pipeline for an uploaded project data or image file (.csv, .txt, .png, .jpg, .jpeg).
 * @param {object} options
 * @param {string} options.filename
 * @param {string} [options.mimetype]
 * @param {Buffer} options.buffer
 * @param {number} [options.maxBytes]
 * @returns {{valid: boolean, statusCode?: number, message?: string, filename?: string, extension?: string, isBinary?: boolean, mimeType?: string, content?: string, byteLength?: number}}
 */
var validateUploadedDataFile = function(options) {
  options = options || {};
  var limits = getUploadLimits();
  var maxBytes = typeof options.maxBytes === 'number' ? options.maxBytes : limits.maxFileSizeBytes;

  // 1. Filename & extension check
  var nameResult = validateFilename(options.filename);
  if (!nameResult.valid) {
    return { valid: false, statusCode: 400, message: nameResult.message };
  }

  // 2. Advisory MIME type check (scoped to the validated extension)
  var mimeResult = validateMimeType(options.mimetype, nameResult.extension);
  if (!mimeResult.valid) {
    return { valid: false, statusCode: 400, message: mimeResult.message };
  }

  // 3. Buffer & size check
  if (!Buffer.isBuffer(options.buffer)) {
    return { valid: false, statusCode: 400, message: 'No file content received.' };
  }

  if (options.buffer.length > maxBytes) {
    return {
      valid: false,
      statusCode: 413,
      message: 'File exceeds the maximum allowed size of ' + limits.maxFileSizeMB + ' MB.'
    };
  }

  // 4. Binary image path (.png / .jpg / .jpeg)
  if (isBinaryImageExtension(nameResult.extension)) {
    var imgValidation = (nameResult.extension === '.png')
      ? validatePngBuffer(options.buffer)
      : validateJpegBuffer(options.buffer);

    if (!imgValidation.valid) {
      return { valid: false, statusCode: 400, message: imgValidation.message };
    }

    return {
      valid: true,
      filename: nameResult.filename,
      extension: nameResult.extension,
      isBinary: true,
      mimeType: getCanonicalImageMimeType(nameResult.extension),
      content: encodeBinaryImageContent(nameResult.extension, options.buffer),
      byteLength: options.buffer.length
    };
  }

  // 5. Magic-byte / executable / archive detection for plain-text files
  var rawSig = detectDangerousSignature(options.buffer, 0);
  if (rawSig) {
    return {
      valid: false,
      statusCode: 400,
      message: 'Harmful or unsupported file content detected (' + rawSig + '). Only valid CSV, TXT, PNG, and JPG files are allowed.'
    };
  }

  // 6. Strict UTF-8 + null-byte + control-character validation for plain-text files
  var utf8Result = validateUtf8TextBuffer(options.buffer);
  if (!utf8Result.valid) {
    return { valid: false, statusCode: 400, message: utf8Result.message };
  }

  if (utf8Result.hasBom) {
    var postBomSig = detectDangerousSignature(options.buffer, 3);
    if (postBomSig) {
      return {
        valid: false,
        statusCode: 400,
        message: 'Harmful or unsupported file content detected (' + postBomSig + '). Only valid CSV, TXT, PNG, and JPG files are allowed.'
      };
    }
  }

  // 7. Decode UTF-8 (stripping BOM if present) and normalize line endings to LF
  var textSlice = utf8Result.hasBom ? options.buffer.slice(3) : options.buffer;
  var content = textSlice.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return {
    valid: true,
    filename: nameResult.filename,
    extension: nameResult.extension,
    isBinary: false,
    mimeType: nameResult.extension === '.csv' ? 'text/csv' : 'text/plain',
    content: content,
    byteLength: options.buffer.length
  };
};


module.exports = {
  getUploadLimits: getUploadLimits,
  isBinaryImageExtension: isBinaryImageExtension,
  getCanonicalImageMimeType: getCanonicalImageMimeType,
  encodeBinaryImageContent: encodeBinaryImageContent,
  decodeBinaryImageContent: decodeBinaryImageContent,
  validateFilename: validateFilename,
  validateMimeType: validateMimeType,
  validatePngBuffer: validatePngBuffer,
  validateJpegBuffer: validateJpegBuffer,
  detectDangerousSignature: detectDangerousSignature,
  validateUtf8TextBuffer: validateUtf8TextBuffer,
  validateUploadedDataFile: validateUploadedDataFile
};
