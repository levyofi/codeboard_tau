/**
 * Controller for handling zip file imports.
 */

'use strict';

var fs = require('fs'),
  path = require('path'),
  importSrv = require('../services/importSrv.js');

var importZipForUser = function(req, res) {
  return res.status(403).json({message: 'Importing projects is disabled.'});
  // Prevent socket timeout for large zip imports (10 minutes)
  if (req.setTimeout) req.setTimeout(600000);
  if (res.setTimeout) res.setTimeout(600000);
  if (req.connection && req.connection.setTimeout) req.connection.setTimeout(600000);

  var tempZipPath = path.join('/tmp', 'upload_' + Date.now() + '_' + Math.floor(Math.random() * 100000) + '.zip');
  var writeStream = null;
  var fileReceived = false;
  var overwrite = req.query.overwrite !== 'false'; // default to true unless explicitly 'false'

  req.busboy.on('field', function(fieldname, val) {
    if (fieldname === 'overwrite') {
      overwrite = (val === 'true' || val === true || val === '1');
    }
  });

  req.busboy.on('file', function(fieldname, file, filename, encoding, mimetype) {
    fileReceived = true;
    writeStream = fs.createWriteStream(tempZipPath);
    file.pipe(writeStream);

    writeStream.on('error', function(err) {
      console.error('Error writing uploaded zip file:', err);
    });
  });

  req.busboy.on('finish', function() {
    if (!fileReceived || !writeStream) {
      return res.status(400).json({message: 'No zip file provided in request.'});
    }

    // Wait for write stream to finish flushing to disk
    writeStream.on('finish', function() {
      importSrv.importZip(tempZipPath, req.user, {overwrite: overwrite})
        .then(function(result) {
          if (fs.existsSync(tempZipPath)) {
            fs.unlinkSync(tempZipPath);
          }
          res.json(200, result);
        })
        .catch(function(err) {
          console.error('Import error:', err);
          if (fs.existsSync(tempZipPath)) {
            fs.unlinkSync(tempZipPath);
          }
          res.status(500).json({message: err.message || 'Failed to import projects.'});
        });
    });
  });

  return req.pipe(req.busboy);
};

module.exports = {
  importZipForUser: importZipForUser
};
