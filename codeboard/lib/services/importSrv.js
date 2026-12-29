/**
 * Service for importing projects from zip archives.
 * Supports archives with <projectId>_<projectName>/Root/... structure
 * and recreates projects with exact IDs in the specified user's account.
 */

'use strict';

var fs = require('fs'),
  path = require('path'),
  child_process = require('child_process'),
  Promise = require('bluebird'),
  db = require('../models'),
  fileValidationSrv = require('./fileValidationSrv.js');

/**
 * Helper to remove directory recursively.
 */
var removeDirRecursive = function(dirPath) {
  if (fs.existsSync(dirPath)) {
    var files = fs.readdirSync(dirPath);
    for (var i = 0; i < files.length; i++) {
      var curPath = path.join(dirPath, files[i]);
      if (fs.lstatSync(curPath).isDirectory()) {
        removeDirRecursive(curPath);
      } else {
        fs.unlinkSync(curPath);
      }
    }
    fs.rmdirSync(dirPath);
  }
};

/**
 * Extracts a zip archive to a destination directory.
 */
var extractZip = function(zipFilePath, destDir) {
  return new Promise(function(resolve, reject) {
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir);
    }
    child_process.execFile('unzip', ['-q', '-o', zipFilePath, '-d', destDir], function(err, stdout, stderr) {
      if (err) {
        return reject(new Error('Failed to unzip archive: ' + (stderr || err.message)));
      }
      resolve(destDir);
    });
  });
};

/**
 * Ensures user is a real Sequelize Model instance.
 * If a plain session object is passed (e.g. req.user), fetches the model from DB.
 */
var getUserInstance = function(user) {
  if (user && typeof user.save === 'function') {
    return Promise.resolve(user);
  }
  var query = (user && user.id) ? { id: user.id } : { username: (user.username || user) };
  return db.User.find({ where: query }).then(function(userInstance) {
    if (!userInstance) {
      throw new Error('User not found in database.');
    }
    return userInstance;
  });
};

/**
 * Associates a project with a user in ProjectsOwners.
 */
var setProjectOwner = function(project, userInstance) {
  var userId = userInstance.id || (typeof userInstance === 'number' ? userInstance : null);
  return project.setOwnerSet([userInstance])
    .catch(function(err) {
      // Fallback: direct insert into ProjectsOwners table
      if (!userId) {
        throw err;
      }
      return db.sequelize.query(
        'INSERT IGNORE INTO `ProjectsOwners` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) VALUES (?, ?, NOW(), NOW())',
        { replacements: [userId, project.id], raw: true }
      );
    })
    .then(function() {
      // Auto-assign TAs for this instructor (Solution 1)
      if (userId) {
        return db.sequelize.query(
          'INSERT IGNORE INTO `ProjectsTAs` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) ' +
          'SELECT it.taId, ?, NOW(), NOW() FROM `InstructorTas` it WHERE it.instructorId = ?',
          { replacements: [project.id, userId], raw: true }
        ).catch(function(err) {
          console.log('Error auto-assigning TAs in importSrv:', err);
        });
      }
    });
};

/**
 * Detect language from codeboard.json or file extensions.
 */
var detectLanguage = function(projectDir) {
  var codeboardJsonPath = path.join(projectDir, 'Root', 'codeboard.json');
  if (!fs.existsSync(codeboardJsonPath)) {
    codeboardJsonPath = path.join(projectDir, 'codeboard.json');
  }

  if (fs.existsSync(codeboardJsonPath)) {
    try {
      var content = fs.readFileSync(codeboardJsonPath, 'utf8');
      var cfg = JSON.parse(content);

      // 1. Direct language property if specified
      if (cfg.language && typeof cfg.language === 'string') {
        var lang = cfg.language.trim();
        if (/python.*unittest/i.test(lang)) {
          return 'Python-UnitTest';
        }
        if (/java.*junit/i.test(lang)) {
          return 'Java-JUnit';
        }
        if (/haskell.*hspec/i.test(lang)) {
          return 'Haskell-HSpec';
        }
        if (/python/i.test(lang)) {
          if (cfg.DirectoryForTestFiles || cfg.DirectoryForTestSubmissionFiles) {
            return 'Python-UnitTest';
          }
          return 'Python';
        }
        if (/java/i.test(lang)) {
          if (cfg.DirectoryForTestFiles || cfg.DirectoryForTestSubmissionFiles) {
            return 'Java-JUnit';
          }
          return 'Java';
        }
        if (/c\+\+/i.test(lang)) return 'C++';
        if (/c/i.test(lang)) return 'C';
        if (/haskell/i.test(lang)) return 'Haskell';
        return lang;
      }

      // 2. Check _comment field (standard Codeboard export format)
      if (cfg._comment && typeof cfg._comment === 'string') {
        var comment = cfg._comment;
        if (/python.*unittest/i.test(comment)) {
          return 'Python-UnitTest';
        }
        if (/java.*junit/i.test(comment)) {
          return 'Java-JUnit';
        }
        if (/haskell.*hspec/i.test(comment)) {
          return 'Haskell-HSpec';
        }
        if (/python/i.test(comment)) {
          if (cfg.DirectoryForTestFiles || cfg.DirectoryForTestSubmissionFiles) {
            return 'Python-UnitTest';
          }
          return 'Python';
        }
        if (/java/i.test(comment)) {
          if (cfg.DirectoryForTestFiles || cfg.DirectoryForTestSubmissionFiles) {
            return 'Java-JUnit';
          }
          return 'Java';
        }
        if (/c\+\+/i.test(comment)) return 'C++';
        if (/c project/i.test(comment) || /\bc\b/i.test(comment)) return 'C';
        if (/haskell/i.test(comment)) return 'Haskell';
      }

      // 3. Check for test directory properties in config
      if (cfg.DirectoryForTestFiles || cfg.DirectoryForTestSubmissionFiles) {
        if (cfg.MainClassForRunning || (cfg.ClassPath && cfg.ClassPath.indexOf('java') !== -1)) {
          return 'Java-JUnit';
        }
        return 'Python-UnitTest';
      }
    } catch (e) {
      // ignore JSON parse error
    }
  }

  // Check file extensions and test folder presence
  var rootScanDir = fs.existsSync(path.join(projectDir, 'Root')) ? path.join(projectDir, 'Root') : projectDir;
  var hasTestDir = fs.existsSync(path.join(rootScanDir, 'test')) || fs.existsSync(path.join(rootScanDir, 'testSubmission'));

  var items = fs.readdirSync(rootScanDir);
  for (var i = 0; i < items.length; i++) {
    var ext = path.extname(items[i]).toLowerCase();
    if (ext === '.py') return hasTestDir ? 'Python-UnitTest' : 'Python';
    if (ext === '.java') return hasTestDir ? 'Java-JUnit' : 'Java';
    if (ext === '.cpp' || ext === '.cc') return 'C++';
    if (ext === '.c') return 'C';
    if (ext === '.hs') return hasTestDir ? 'Haskell-HSpec' : 'Haskell';
  }

  return hasTestDir ? 'Python-UnitTest' : 'Python';
};

/**
 * Scans a folder hierarchy and builds file records for Codeboard.
 */
var buildFileRecords = function(rootDir) {
  var fileRecords = [];
  var currentUId = 0;

  // Top-level Root directory record
  fileRecords.push({
    filename: 'Root',
    path: '',
    uniqueId: 0,
    parentUId: -1,
    isFolder: true,
    content: '',
    isHidden: false
  });

  var traverse = function(dirOnDisk, parentUId, relPath) {
    var entries = fs.readdirSync(dirOnDisk);
    entries.sort();

    for (var i = 0; i < entries.length; i++) {
      var entryName = entries[i];
      // Skip system metadata files like __MACOSX, .DS_Store, and AppleDouble ._* files
      if (entryName === '__MACOSX' || entryName === '.DS_Store' || entryName.indexOf('._') === 0) {
        continue;
      }

      var entryPathOnDisk = path.join(dirOnDisk, entryName);
      var stat = fs.lstatSync(entryPathOnDisk);

      currentUId++;
      var entryUId = currentUId;
      var isFolder = stat.isDirectory();
      var isTestSubmission = (
        entryName === 'testSubmission' ||
        entryName === 'test_submission' ||
        relPath === 'Root/testSubmission' ||
        relPath.indexOf('Root/testSubmission/') === 0 ||
        relPath === 'Root/test_submission' ||
        relPath.indexOf('Root/test_submission/') === 0
      );
      var isHidden = (entryName === 'codeboard.json' || entryName.charAt(0) === '.' || isTestSubmission);

      if (isFolder) {
        fileRecords.push({
          filename: entryName,
          path: relPath,
          uniqueId: entryUId,
          parentUId: parentUId,
          isFolder: true,
          content: '',
          isHidden: isHidden
        });
        traverse(entryPathOnDisk, entryUId, relPath + '/' + entryName);
      } else {
        var content = '';
        if (fileValidationSrv.isBinaryImageExtension(entryName)) {
          var rawBuf = fs.readFileSync(entryPathOnDisk);
          var ext = path.extname(entryName).toLowerCase();
          content = fileValidationSrv.encodeBinaryImageContent(ext, rawBuf);
        } else {
          try {
            content = fs.readFileSync(entryPathOnDisk, 'utf8');
          } catch (e) {
            content = fs.readFileSync(entryPathOnDisk).toString('binary');
          }
        }

        fileRecords.push({
          filename: entryName,
          path: relPath,
          uniqueId: entryUId,
          parentUId: parentUId,
          isFolder: false,
          content: content,
          isHidden: isHidden
        });
      }
    }
  };

  traverse(rootDir, 0, 'Root');

  return {
    files: fileRecords,
    lastUId: currentUId
  };
};

/**
 * Identifies project directories from the extracted zip archive.
 */
var findProjectDirs = function(baseDir) {
  var dirs = [];
  var entries = fs.readdirSync(baseDir).filter(function(e) {
    return e !== '__MACOSX' && e.charAt(0) !== '.';
  });

  // If there's a single wrapper directory inside the zip, step into it
  if (entries.length === 1) {
    var singleEntryPath = path.join(baseDir, entries[0]);
    if (fs.lstatSync(singleEntryPath).isDirectory()) {
      var subEntries = fs.readdirSync(singleEntryPath).filter(function(e) {
        return e !== '__MACOSX' && e.charAt(0) !== '.';
      });
      var looksLikeWrapper = subEntries.some(function(e) {
        return e === 'Root' || /^\d+_.+$/.test(e);
      });
      if (looksLikeWrapper && subEntries.indexOf('codeboard.json') === -1) {
        baseDir = singleEntryPath;
        entries = subEntries;
      }
    }
  }

  // Check if baseDir itself is a single project
  if (entries.indexOf('Root') !== -1 || entries.indexOf('codeboard.json') !== -1) {
    var baseName = path.basename(baseDir);
    var idMatch = baseName.match(/^(\d+)_(.+)$/);
    return [{
      dirPath: baseDir,
      id: idMatch ? parseInt(idMatch[1], 10) : null,
      name: idMatch ? idMatch[2] : baseName
    }];
  }

  // Otherwise, inspect each subdirectory
  for (var i = 0; i < entries.length; i++) {
    var cur = path.join(baseDir, entries[i]);
    if (fs.lstatSync(cur).isDirectory() && entries[i] !== '__MACOSX' && entries[i].charAt(0) !== '.') {
      var match = entries[i].match(/^(\d+)_(.+)$/);
      dirs.push({
        dirPath: cur,
        id: match ? parseInt(match[1], 10) : null,
        name: match ? match[2] : entries[i]
      });
    }
  }

  return dirs;
};

/**
 * Imports a single project into the database.
 */
var importSingleProject = function(projectInfo, userInstance, options) {
  var rootDir = fs.existsSync(path.join(projectInfo.dirPath, 'Root'))
    ? path.join(projectInfo.dirPath, 'Root')
    : projectInfo.dirPath;

  var language = detectLanguage(projectInfo.dirPath);
  var fileData = buildFileRecords(rootDir);
  var files = fileData.files;
  var lastUId = fileData.lastUId;
  var projectId = projectInfo.id;
  var projectName = projectInfo.name;

  return Promise.resolve().then(function() {
    if (projectId !== null) {
      return db.Project.find({
        where: {id: projectId},
        include: [{model: db.User, as: 'ownerSet'}]
      });
    }
    return null;
  }).then(function(existingProject) {
    if (existingProject) {
      if (!options.overwrite) {
        return {
          id: existingProject.id,
          name: existingProject.projectname,
          language: existingProject.language,
          fileCount: files.length,
          status: 'skipped (already exists)'
        };
      }

      // Overwrite existing project
      return existingProject.updateAttributes({
        projectname: projectName,
        language: language,
        lastUId: lastUId,
        isLtiAllowed: true,
        ltiKey: existingProject.ltiKey || 'TAU_CS101',
        ltiSecret: existingProject.ltiSecret || 'TAU_CS101_V'
      }).then(function(updatedPrj) {
        return setProjectOwner(updatedPrj, userInstance);
      }).then(function() {
        return db.File.destroy({where: {ProjectId: existingProject.id}});
      }).then(function() {
        return Promise.map(files, function(f) {
          f.ProjectId = existingProject.id;
          return db.File.create(f);
        }, {concurrency: 1});
      }).then(function() {
        return {
          id: existingProject.id,
          name: projectName,
          language: language,
          fileCount: files.length,
          status: 'overwritten'
        };
      });
    } else {
      // Create new project with explicit ID
      var prjData = {
        projectname: projectName,
        language: language,
        description: 'Imported project: ' + projectName,
        lastUId: lastUId,
        code: '42',
        isPrivate: false,
        isSubmissionAllowed: false,
        isTimeRestricted: false,
        isLtiAllowed: true,
        ltiKey: 'TAU_CS101',
        ltiSecret: 'TAU_CS101_V'
      };
      if (projectId !== null) {
        prjData.id = projectId;
      }

      return db.Project.create(prjData).then(function(newPrj) {
        return setProjectOwner(newPrj, userInstance).then(function() {
          return Promise.map(files, function(f) {
            f.ProjectId = newPrj.id;
            return db.File.create(f);
          }, {concurrency: 1});
        }).then(function() {
          return {
            id: newPrj.id,
            name: projectName,
            language: language,
            fileCount: files.length,
            status: 'created'
          };
        });
      });
    }
  });
};

/**
 * Main function to import projects from a zip file.
 * @param {string} zipFilePath - absolute path to the zip file
 * @param {object} user - User instance from db or plain user object { id: ..., username: ... }
 * @param {object} options - { overwrite: boolean }
 * @returns {Promise} resolves to { success: boolean, count: number, results: array }
 */
var importZip = function(zipFilePath, user, options) {
  options = options || {};
  if (typeof options.overwrite === 'undefined') {
    options.overwrite = true;
  }

  var tempExtractDir = path.join('/tmp', 'codeboard_import_' + Date.now() + '_' + Math.floor(Math.random() * 100000));

  return getUserInstance(user)
    .then(function(realUser) {
      return extractZip(zipFilePath, tempExtractDir)
        .then(function() {
          var projectDirs = findProjectDirs(tempExtractDir);
          if (projectDirs.length === 0) {
            throw new Error('No valid project folders found in the uploaded zip file.');
          }

          return Promise.map(projectDirs, function(projectInfo) {
            return importSingleProject(projectInfo, realUser, options);
          }, {concurrency: 5});
        });
    })
    .then(function(results) {
      removeDirRecursive(tempExtractDir);

      var createdCount = results.filter(function(r) { return r.status === 'created' || r.status === 'overwritten'; }).length;
      return {
        success: true,
        total: results.length,
        createdOrUpdated: createdCount,
        results: results
      };
    })
    .catch(function(err) {
      if (fs.existsSync(tempExtractDir)) {
        removeDirRecursive(tempExtractDir);
      }
      throw err;
    });
};

module.exports = {
  importZip: importZip
};
