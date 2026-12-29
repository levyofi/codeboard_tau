/**
 * Created by haches on 7/27/14.
 *
 * Controller for file uploads.
 */

var fs = require('fs'),
  path = require('path'),
  Busboy = require('busboy'),
  db = require('../models'),
  config = require('../config/config.js'),
  fileValidationSrv = require('../services/fileValidationSrv.js'),
  gm = require('gm');


/**
 * Function to resize the picture stored at aImgPath. The original picutre
 * will be overwritten with the resized one.
 * @param {string} aImgPath path and filename of the picture to resize
 * @param {int} aSize the pixel size to which to resize (ratio will be preserved)
 */
var resizePicture = function (aImgPath, aSize) {

  // determine the full path of to where the pictures are stored
  var imgPath = path.join(config.root, config.envFolder, aImgPath);

  try {
    gm(imgPath)
      .background('white')
      .flatten()
      .strip()
      .resize(aSize, aSize)
      .write(imgPath, function (err) {
        if (err) {
          console.log('Server.uploadCtrljs.resizePicture: Error with: ' + imgPath + '; Detail: ' + JSON.stringify(err));
        }
      });
  }
  catch (e) {
    console.log('Server.uploadCtrljs.resizePicture: Error trying to resize: ' + imgPath);
  }
};


/**
 * Function to handle the uploading of images.
 */
var userImage = function (req, res) {

  var relativePath = '';

  req.busboy.on('file', function (aFieldname, aFile, aFilename, aEncoding, aMimetype) {

    //console.log('File [' + aFieldname + ']: filename: ' + aFilename + ', encoding: ' + aEncoding + ', mimetype: ' + aMimetype);

    // Note: we create a filename with a random element in it.
    // This way, Angular will automatically detect the change in the URL and reload the picture
    // otherwise we'd have to trigger the reload manually which is cumbersome to do
    var randomNumber = Math.floor(Math.random() * 1000000000);

    // Note: we give all files a .jpg extension, even if they are png, gif or something else
    // Once the file is upload, we'll reformat it to jpg. This way, we can reuse the same name before
    // and after the reformating of the picture and don't need to worry if the correct filename is in the database.
    var newFileName = req.user.id + '_' + randomNumber + '.jpg';

    relativePath = path.join(config.userProfileImagePath, newFileName);

    // the path were we store the file
    var saveTo = path.join(config.root, config.envFolder, relativePath);

    var writeStream = fs.createWriteStream(saveTo);
    aFile.pipe(writeStream);

    writeStream.on('error', function (err) {
      console.log('Server.uploadCtrljs.userImage: Error during busboy.onFile event: ' + JSON.stringify(err));
    });

    aFile.on('end', function () {
      // called when the file is fully uploaded
      // console.log('Server.UploadCtrl: aFile.onEnd event');
    });
  });

  req.busboy.on('finish', function () {

    resizePicture(relativePath, 250);

    // update the url of the picture in the database (it might point to a default picture)
    // delete the previous picture
    db.User
      .find(req.user.id)
      .then(function (usr) {

        // delete the current user picture (if it's not one of the default smily pictures)
        var oldImagePath = usr.imageUrl;
        if (oldImagePath.search(/defaults\/smile/) == -1) {
          // if we're in here, then the regexp did not match on "defaults/smile" which is part of the default picture Url
          var fileToDelete = path.join(config.root, config.envFolder, oldImagePath);
          fs.unlink(fileToDelete, function (err) {
            if (err){
              console.log('Server.UploadCtrl: Error deleting user image: ' + fileToDelete);
            }
          });
        }

        // update the imageUrl to the new path
        return usr.updateAttributes({imageUrl: relativePath});
      })
      .then(function () {
        //console.log('Server.UploadCtrl: Busboy finished, sending 200 response.');
        res.json(200, {imageUrl: relativePath});
      });
  });

  return req.pipe(req.busboy);
};


/**
 * Returns upload configuration (max size, allowed extensions) for project data files.
 */
var getProjectUploadConfig = function (req, res) {
  var limits = fileValidationSrv.getUploadLimits();
  return res.status(200).json({
    maxFileSizeMB: limits.maxFileSizeMB,
    maxFileSizeBytes: limits.maxFileSizeBytes,
    allowedExtensions: limits.allowedExtensions
  });
};


/**
 * Handles uploading a .csv or .txt data file to a project (strictly for project owners and TAs).
 * Uploaded files are validated for safety and size, stored in the project's File table with
 * isHidden = false (visible to students), and returned so the IDE can sync its file tree.
 */
var uploadProjectDataFile = function (req, res) {
  var projectId = req.params.projectId;
  var limits = fileValidationSrv.getUploadLimits();
  var maxBytes = limits.maxFileSizeBytes;

  var contentType = req.headers && req.headers['content-type'] ? req.headers['content-type'] : '';
  if (contentType.toLowerCase().indexOf('multipart/form-data') === -1) {
    return res.status(400).json({ message: 'Expected multipart/form-data upload.' });
  }

  var busboy;
  try {
    busboy = new Busboy({
      headers: req.headers,
      limits: {
        fileSize: maxBytes,
        files: 1,
        fields: 10
      }
    });
  } catch (e) {
    return res.status(400).json({ message: 'Invalid multipart upload request.' });
  }

  var responseSent = false;
  var sendResponse = function (statusCode, payload) {
    if (responseSent) return;
    responseSent = true;
    return res.status(statusCode).json(payload);
  };

  var fileReceived = false;
  var limitExceeded = false;
  var uploadedFilename = '';
  var uploadedMimetype = '';
  var chunks = [];
  var totalBytes = 0;

  var requestedParentUId = null;
  var overwrite = false;

  busboy.on('field', function (fieldname, val) {
    if (fieldname === 'parentUId' && val !== '' && val !== null && val !== undefined) {
      var parsed = parseInt(val, 10);
      if (!isNaN(parsed) && parsed >= 0) {
        requestedParentUId = parsed;
      }
    } else if (fieldname === 'overwrite') {
      overwrite = (val === 'true' || val === true || val === '1');
    }
  });

  busboy.on('file', function (fieldname, fileStream, filename, encoding, mimetype) {
    if (fileReceived) {
      // Drain any extra files beyond the single allowed file
      fileStream.resume();
      return;
    }

    fileReceived = true;
    uploadedFilename = filename || '';
    uploadedMimetype = mimetype || '';

    fileStream.on('data', function (chunk) {
      if (limitExceeded) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        limitExceeded = true;
        chunks = [];
        return;
      }
      chunks.push(chunk);
    });

    fileStream.on('limit', function () {
      limitExceeded = true;
      chunks = [];
      fileStream.resume();
    });

    fileStream.on('error', function (err) {
      console.error('Server.uploadCtrl.uploadProjectDataFile: file stream error:', err);
      sendResponse(400, { message: 'Error reading uploaded file stream.' });
    });
  });

  busboy.on('error', function (err) {
    console.error('Server.uploadCtrl.uploadProjectDataFile: busboy error:', err);
    sendResponse(400, { message: 'Failed to parse uploaded file.' });
  });

  busboy.on('finish', function () {
    if (responseSent) return;

    if (!fileReceived) {
      return sendResponse(400, { message: 'No file provided in upload request.' });
    }

    if (limitExceeded) {
      return sendResponse(413, {
        message: 'File exceeds the maximum allowed size of ' + limits.maxFileSizeMB + ' MB.'
      });
    }

    var fileBuffer = Buffer.concat(chunks);
    chunks = []; // free chunk references promptly

    var validation = fileValidationSrv.validateUploadedDataFile({
      filename: uploadedFilename,
      mimetype: uploadedMimetype,
      buffer: fileBuffer,
      maxBytes: maxBytes
    });

    if (!validation.valid) {
      return sendResponse(validation.statusCode || 400, { message: validation.message });
    }

    db.Project
      .find({
        where: { id: projectId },
        include: [
          {
            model: db.File,
            as: 'fileSet',
            attributes: ['id', 'filename', 'path', 'uniqueId', 'parentUId', 'isFolder', 'isHidden']
          }
        ]
      })
      .then(function (project) {
        if (!project) {
          return sendResponse(404, { message: 'Project not found.' });
        }

        var existingFiles = project.fileSet || [];
        var byUniqueId = {};
        var rootFolder = null;
        var maxExistingUId = project.lastUId || 0;

        for (var i = 0; i < existingFiles.length; i++) {
          var f = existingFiles[i];
          byUniqueId[f.uniqueId] = f;
          if (f.uniqueId > maxExistingUId) {
            maxExistingUId = f.uniqueId;
          }
          if (f.uniqueId === 0 || (f.isFolder && f.parentUId === -1)) {
            rootFolder = f;
          }
        }

        if (!rootFolder) {
          return sendResponse(500, { message: 'Project root folder could not be found.' });
        }

        // Resolve target parent folder server-side (never trust client-supplied path)
        var targetParent = rootFolder;
        if (requestedParentUId !== null && byUniqueId[requestedParentUId]) {
          var candidate = byUniqueId[requestedParentUId];
          if (candidate.isFolder) {
            targetParent = candidate;
          } else if (byUniqueId[candidate.parentUId] && byUniqueId[candidate.parentUId].isFolder) {
            targetParent = byUniqueId[candidate.parentUId];
          }
        }

        var pathPrefix = targetParent.path === '' ? '' : targetParent.path + '/';
        var targetPath = pathPrefix + targetParent.filename;

        // Check for existing node with the same filename in targetParent
        var existingMatch = null;
        for (var j = 0; j < existingFiles.length; j++) {
          if (existingFiles[j].parentUId === targetParent.uniqueId &&
              existingFiles[j].filename === validation.filename) {
            existingMatch = existingFiles[j];
            break;
          }
        }

        if (existingMatch) {
          if (existingMatch.isFolder) {
            return sendResponse(409, {
              message: 'A folder named "' + validation.filename + '" already exists in this location.'
            });
          }
          if (!overwrite) {
            return sendResponse(409, {
              message: 'A file named "' + validation.filename + '" already exists in this folder. Check "Overwrite existing file" to replace it.'
            });
          }

          return db.File
            .find(existingMatch.id)
            .then(function (fileRow) {
              if (!fileRow) {
                return sendResponse(404, { message: 'Existing file could not be found for overwrite.' });
              }
              return fileRow.updateAttributes({
                content: validation.content,
                isHidden: false
              });
            })
            .then(function (updatedFile) {
              if (!updatedFile || responseSent) return;
              return sendResponse(200, {
                message: 'File "' + updatedFile.filename + '" updated successfully.',
                overwritten: true,
                lastUId: maxExistingUId,
                isBinary: Boolean(validation.isBinary),
                byteLength: validation.byteLength,
                file: {
                  id: updatedFile.id,
                  filename: updatedFile.filename,
                  path: updatedFile.path,
                  uniqueId: updatedFile.uniqueId,
                  parentUId: updatedFile.parentUId,
                  isFolder: updatedFile.isFolder,
                  isHidden: updatedFile.isHidden,
                  content: updatedFile.content
                }
              });
            });
        }

        // Create a new visible file in the project
        var nextUId = maxExistingUId + 1;
        var createdFileRef = null;

        return db.File
          .create({
            filename: validation.filename,
            path: targetPath,
            uniqueId: nextUId,
            parentUId: targetParent.uniqueId,
            isFolder: false,
            content: validation.content,
            isHidden: false
          })
          .then(function (newFile) {
            createdFileRef = newFile;
            return project.addFileSet(newFile);
          })
          .then(function () {
            return project.updateAttributes({ lastUId: nextUId });
          })
          .then(function () {
            return sendResponse(201, {
              message: 'File "' + createdFileRef.filename + '" uploaded successfully.',
              overwritten: false,
              lastUId: nextUId,
              isBinary: Boolean(validation.isBinary),
              byteLength: validation.byteLength,
              file: {
                id: createdFileRef.id,
                filename: createdFileRef.filename,
                path: createdFileRef.path,
                uniqueId: createdFileRef.uniqueId,
                parentUId: createdFileRef.parentUId,
                isFolder: createdFileRef.isFolder,
                isHidden: createdFileRef.isHidden,
                content: createdFileRef.content
              }
            });
          });
      })
      .catch(function (err) {
        console.error('Server.uploadCtrl.uploadProjectDataFile: DB error:', err);
        var msg = 'Failed to save uploaded file.';
        if (err && (err.code === 'ER_NET_PACKET_TOO_LARGE' || err.code === 'ER_DATA_TOO_LONG')) {
          msg = 'Database rejected the file because it exceeds the configured MySQL packet/column size.';
        }
        return sendResponse(500, { message: msg });
      });
  });

  req.pipe(busboy);
};


module.exports = {
  userImage: userImage,
  getProjectUploadConfig: getProjectUploadConfig,
  uploadProjectDataFile: uploadProjectDataFile
};
