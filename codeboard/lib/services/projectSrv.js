/**
 * Created by haches on 7/24/14.
 *
 * This service module provides a number of
 * utility functions for projects. Many of
 * them are perform database operations.
 *
 */

'use strict';

var db = require('../models'),
  Promise = require('bluebird');

/**
 * Returns a promise that resolved to true if the projectId is valid.
 * @param projectId the id for which to check if a project exists
 * @returns {*|Promise} resolved to true or false
 */
var isValidProjectId = function(projectId) {
  return db.Project
    .find(projectId)
    .then(function(prj) {
      var result = true;

      if(prj === null) {
        result = false;
      }

      return result;
    });
};


/**
 * Returns a promise that resolves to true if the project with the given id is a public project.
 * @param projectId the id of the project to check
 * @returns {*|Promise} resolved to true or false
 */
var isPublicProject = function(projectId) {
  return db.Project
    .find(projectId)
    .then(function(prj) {

      var result = false;

      if(prj !== null && prj.isPrivate === false) {
        result = true;
      }

      return result;
    });
};


/**
 * Returns a promise that resolves to an array that contains
 * the usernames of the ownerSet of the project.
 * @param projectId the id of the project
 * @returns a promise that resovles to an array of usernames
 */
var getProjectOwners = function(projectId) {
  return db.Project
    .find(
    {
      where: {id: projectId},
      include: [
        {model: db.User, as: 'ownerSet', attributes: ['username'], required: false}
      ]
    })
    .then(function(prj) {
      var result = [];
      if (!prj || !prj.ownerSet) return result;
      var owners = prj.ownerSet;

      for(var i = 0; i < owners.length; i++) {
        result.push(owners[i].username);
      }

      return result;
    })
    .catch(function(err) {
      console.error('Error in getProjectOwners:', err);
      return [];
    });
};


/**
 * Returns a promise that resolves to an array that contains
 * the usernames of the userSet of the project.
 * @param projectId the id of the project
 * @returns a promise that resovles to an array of usernames
 */
var getProjectUsers = function(projectId) {
  return db.Project
    .find(
    {
      where: {id: projectId},
      include: [
        {model: db.User, as: 'userSet', attributes: ['username'], required: false}
      ]
    })
    .then(function(prj) {
      var result = [];
      if (!prj || !prj.userSet) return result;

      var users = prj.userSet;
      for(var i = 0; i < users.length; i++) {
        result.push(users[i].username);
      }

      return result;
    })
    .catch(function(err) {
      console.error('Error in getProjectUsers:', err);
      return [];
    });
};


/**
 * @description Returns a promise that resolves to true if given user is owner of given project.
 * @param projectId the id of the project to check
 * @param username the name of the user whom to check for ownership
 * @returns {*|Promise} resolves to true if user is an owner of the project
 */
var isProjectOwner = function(projectId, username) {

  return getProjectOwners(projectId)
    .then(function(ownerArray) {

      var isOwner = ownerArray.some(function(element, index, array) {
        return(element === username);
      });

      return isOwner;
    });
};


/**
 * Returns a promise that resolves to an array that contains
 * the usernames of the TAs of the project (both direct and via InstructorTas).
 * @param projectId the id of the project
 * @returns a promise that resolves to an array of usernames
 */
var getProjectTAs = function(projectId) {
  return db.Project
    .find({
      where: {id: projectId},
      include: [
        {model: db.User, as: 'taSet', attributes: ['username'], required: false},
        {model: db.User, as: 'ownerSet', attributes: ['id', 'username'], required: false}
      ]
    })
    .then(function(prj) {
      if (!prj) return [];
      var directTAs = [];
      if (prj.taSet) {
        for (var i = 0; i < prj.taSet.length; i++) {
          directTAs.push(prj.taSet[i].username);
        }
      }

      var ownerIds = [];
      if (prj.ownerSet) {
        for (var j = 0; j < prj.ownerSet.length; j++) {
          ownerIds.push(prj.ownerSet[j].id);
        }
      }

      if (ownerIds.length === 0) {
        return directTAs;
      }

      // Check InstructorTas for auto-assigned TAs (Solution 1)
      return db.InstructorTa.findAll({
        where: {instructorId: {in: ownerIds}}
      }).then(function(instructorTas) {
        if (!instructorTas || instructorTas.length === 0) {
          return directTAs;
        }

        var taUserIds = [];
        for (var k = 0; k < instructorTas.length; k++) {
          taUserIds.push(instructorTas[k].taId);
        }

        return db.User.findAll({
          where: {id: {in: taUserIds}},
          attributes: ['username']
        }).then(function(taUsers) {
          var allTAs = directTAs.slice();
          if (taUsers) {
            for (var m = 0; m < taUsers.length; m++) {
              if (allTAs.indexOf(taUsers[m].username) === -1) {
                allTAs.push(taUsers[m].username);
              }
            }
          }
          return allTAs;
        });
      });
    })
    .catch(function(err) {
      console.error('Error in getProjectTAs:', err);
      return [];
    });
};


/**
 * Returns a promise that resolves to true if given user is TA of given project.
 * @param projectId the id of the project to check
 * @param username the name of the user whom to check
 * @returns {Promise} resolves to true if user is a TA of the project
 */
var isProjectTA = function(projectId, username) {
  return getProjectTAs(projectId)
    .then(function(taArray) {
      return taArray.some(function(element) {
        return element === username;
      });
    });
};


/**
 * Returns a promise that resolves to true if given user is either Owner or TA.
 * @param projectId the id of the project to check
 * @param username the name of the user whom to check
 * @returns {Promise} resolves to true if user is staff (Owner or TA)
 */
var isProjectStaff = function(projectId, username) {
  return isProjectOwner(projectId, username)
    .then(function(isOwner) {
      if (isOwner) return true;
      return isProjectTA(projectId, username);
    });
};



/**
 * @description Returns a promise that resolves to true if the user with given username is a user of given project.
 * @param projectId the id of the project to check
 * @param username the name of the user whom to check
 * @returns {*|Promise} resolves to true if user is a valid user of the project
 */
var isProjectUser = function(projectId, username) {

  return getProjectUsers(projectId)
    .then(function(userArray) {

      var isUser = userArray.some(function(element, index, array) {
        return(element === username);
      });

      return isUser;
    });
};


/**
 * @description Returns a promise that resolves to true if the user with given username is an owner or a user of a given project.
 * @param projectId the id of the project to check
 * @param username the name of the user whom to check
 * @returns {*|Promise} resolves to true if user is a valid owner or user of the project
 */
var isProjectOwnerOrUser = function(projectId, username) {

  var checks = [];
  // push the two checks, for owner and user, that we want to run
  checks.push(isProjectOwner(projectId, username));
  checks.push(isProjectUser(projectId, username));

  // argument '2' means both promises in check must finish and return
  return Promise.some(checks, 2)
    .then(function(result) {
      // result is an array of length 2, containing boolean values indicating if current user is a project owner or user
      // at least one of the two result values must be true
      return result[0] || result[1];
    });
};


var setUsersOfProject = function(project, listOfUserNames, asOwners) {

  return db.User
    .findAll({where: {username: {in: listOfUserNames}}})
    .then(function(users) {
      if(users === null) {
        return project;
      }
      if(asOwners) {
        return project.setOwnerSet(users);
      }
      else {
        return project.setUserSet(users);
      }
    })
    .then(function(users) {
      // we are not interested in the associated users but want to return the project
      return project;
    })
    .error(function(err) {
      return err;
    });
};


/**
 * Returns a promise that resolve to the project that was provided as the input argument
 * @param project the project to update
 * @param listOfUserNames array with the usernames that should be the new owners of the project
 */
var setUsersAsOwners = function(project, listOfUserNames) {
  return setUsersOfProject(project, listOfUserNames, true);
};


/**
 * Returns a promise that resolve to the project that was provided as the input argument
 * @param project the project to update
 * @param listOfUserNames array with usernames that should be the new users of the project
 */
var setUsersAsUsers = function(project, listOfUserNames) {
  return setUsersOfProject(project, listOfUserNames, false);
};


/**
 * Sets the TAs of a project to the given list of usernames.
 * @param project the project to update
 * @param listOfUserNames array with usernames of the TAs
 */
var setUsersAsTAs = function(project, listOfUserNames) {
  return db.User
    .findAll({where: {username: {in: listOfUserNames}}})
    .then(function(users) {
      if (!users) return project;
      return project.setTaSet(users);
    })
    .then(function() {
      return project;
    })
    .error(function(err) {
      return err;
    });
};



/**
 * Add new files and associate them with a project.
 * @param fileArray an array of files where each file contains the data necessary for creating an new file
 * @param project the project to update
 * @returns a promise that resolves when all the new files have been created and added the project
 */
var addNewFiles = function(fileArray, project) {

  /* the promises is an array of promises */
  var promises = [];

  /* array to store references to the files we create */
  var newFiles = [];

  for(var i = 0; i < fileArray.length; i++) {

    // create a new promise for the creation of the file
    var x = new Promise(function(resolve, reject) {

      db.File
        .create({
          filename: fileArray[i].filename,
          path: fileArray[i].path,
          uniqueId: fileArray[i].uniqueId,
          parentUId: fileArray[i].parentUId,
          isFolder: fileArray[i].isFolder,
          content: fileArray[i].content,
          isHidden: fileArray[i].isHidden
        })
        .then(function(file) {
          newFiles.push(file);
          resolve(); // resolve the promise once we've stored a reference to the new file
        });

    });

    promises.push(x); // store the promise
  }

  // only when all promises were resolved (i.e. we have created all the files and stored their ids) we continue
  Promise.all(promises).then(function() {

    // clear the promises array
    promises = [];

    for(var i = 0; i < newFiles.length; i++) {
      promises.push(project.addFileSet(newFiles[i]));
    }

    return Promise.all(promises);
  });
};


/**
 * Updates files that are associated with a project.
 * @param fileArray an array of files where each file contains the data necessary for updateing a file.
 * Each file must have an 'id' property that relates to the database id of the file that should be updated.
 * @param project the project to update
 * @returns a promise that resolves when all the files have been updated
 */
var updateExistingFiles = function(fileArray, project) {

  /* the promises is an array of promises */
  var promises = [];

  /* array to store references to the files we create */
  var newFiles = [];

  var updateValues = {};
  for(var i = 0; i < fileArray.length; i++) {
    updateValues[fileArray[i].id] = fileArray[i];
  }


  for(var j = 0; j < fileArray.length; j++) {

    var p = new Promise(function(resolve, reject) {

      db.File
        .find(fileArray[j].id)
        .then(function(file) {
          return file.updateAttributes({
            filename: updateValues[file.id].filename,
            path: updateValues[file.id].path,
            uniqueId: updateValues[file.id].uniqueId,
            parentUId: updateValues[file.id].parentUId,
            isFolder: updateValues[file.id].isFolder,
            content: updateValues[file.id].content,
            isHidden: updateValues[file.id].isHidden
          });
        })
        .then(function(file) {
          resolve(); // resolve the promise
        });
    });

    promises.push(p);
  }

  return Promise.all(promises);
};


/**
 * Deletes files from a project.
 * @param fileIdsToDelete an array with the ids of the files that should be deleted
 * @param project the project to which the files belong
 * @returns {*|Promise} a promise that resolves once the files are deleted
 */
var removeFilesFromProject = function(fileIdsToDelete, project) {

  // delete all the files that the user deleted
  return db.File
    .destroy({where: {id: fileIdsToDelete}});

};


/**
 * Partition files into visible vs hidden.
 * A file or folder is visible if:
 * 1. It is not marked isHidden (isHidden !== true).
 * 2. It is Root (uniqueId === 0 or parentUId === -1), OR its parent exists in the project, is a folder, and is visible.
 * Any file or folder whose parent or ancestor is hidden is classified as hidden.
 */
var partitionFilesByVisibility = function(fileSet) {
  if (!fileSet || !Array.isArray(fileSet)) {
    return { visible: [], hidden: [] };
  }

  var fileMap = {};
  for (var i = 0; i < fileSet.length; i++) {
    var f = fileSet[i];
    var uId = (f.uniqueId !== undefined) ? f.uniqueId : f.dataValues.uniqueId;
    fileMap[uId] = f;
  }

  var isVisibleCache = {};
  var isFileVisible = function(uId) {
    if (isVisibleCache[uId] !== undefined) {
      return isVisibleCache[uId];
    }
    var node = fileMap[uId];
    if (!node) {
      isVisibleCache[uId] = false;
      return false;
    }
    var isHidden = (node.isHidden !== undefined) ? node.isHidden : node.dataValues.isHidden;
    if (isHidden) {
      isVisibleCache[uId] = false;
      return false;
    }
    var pUId = (node.parentUId !== undefined) ? node.parentUId : node.dataValues.parentUId;
    if (pUId === -1 || uId === 0) {
      isVisibleCache[uId] = !isHidden;
      return isVisibleCache[uId];
    }
    var parentNode = fileMap[pUId];
    if (!parentNode) {
      isVisibleCache[uId] = false;
      return false;
    }
    var parentIsFolder = (parentNode.isFolder !== undefined) ? parentNode.isFolder : parentNode.dataValues.isFolder;
    if (!parentIsFolder) {
      isVisibleCache[uId] = false;
      return false;
    }
    isVisibleCache[uId] = false;
    var parentVisible = isFileVisible(pUId);
    isVisibleCache[uId] = parentVisible;
    return parentVisible;
  };

  var visibleFiles = [];
  var hiddenFiles = [];
  for (var j = 0; j < fileSet.length; j++) {
    var file = fileSet[j];
    var id = (file.uniqueId !== undefined) ? file.uniqueId : file.dataValues.uniqueId;
    if (isFileVisible(id)) {
      visibleFiles.push(file);
    } else {
      hiddenFiles.push(file);
    }
  }

  return {
    visible: visibleFiles,
    hidden: hiddenFiles
  };
};

/**
 * Returns a promise that resolves into an array containing all the project's hidden files.
 * @param {number} projectId the id of the project for which to retrieve the files.
 * @param {boolean} includeHiddenFolders if true, hidden folders are included, otherwise only hidden files are returned
 * @returns {*|Promise} a promise
 */
var getAllHiddenFilesOfProject = function(projectId, includeHiddenFolders) {
  return db.Project
    .findAll(
    {
      where: {id: projectId},
      include: [
        {model: db.File, as: 'fileSet'}
      ]
    })
    .then(function(prj) {
      if(prj.length === 0 || !prj[0].fileSet) {
        return [];
      }
      var partition = partitionFilesByVisibility(prj[0].fileSet);
      if (includeHiddenFolders) {
        return partition.hidden;
      } else {
        return partition.hidden.filter(function(f) {
          var isFolder = (f.isFolder !== undefined) ? f.isFolder : f.dataValues.isFolder;
          return !isFolder;
        });
      }
    });
};


/**
 * Taking two arrays with files, the function combines them and returns a single array.
 * If the input 'hiddenFiles' contains any folders, they are discarded.
 * @param hiddenFiles the hidden files for a project, retrieved from the database
 * @param userFiles the files send by the user
 * @return {*} and array of files were elements are object in the form {'filename':'xx', 'content':'yy'}
 */
var getCombinedFiles = function(hiddenFiles, userFiles, allowUserOverride) {
  var result = (userFiles || []).slice();

  if (allowUserOverride) {
    // Owner/TA mode: userFiles already contain IDE files (including any unsaved edits to hidden files)
    var existingFilenames = {};
    for (var j = 0; j < result.length; j++) {
      var ufn = result[j].filename || '';
      existingFilenames[ufn] = true;
      var baseName = ufn.split('/').pop();
      existingFilenames[baseName] = true;
    }

    for (var i = 0; i < hiddenFiles.length; i++) {
      var f = hiddenFiles[i];
      if (f.isFolder === false) {
        var fullPath = (f.path ? f.path + '/' : '') + f.filename;
        if (!existingFilenames[fullPath] && !existingFilenames[f.filename]) {
          result.push({filename: fullPath, content: f.content});
        }
      }
    }
    return result;
  }

  // Student/Submission mode: authoritative hidden files from DB must overwrite any colliding student files
  var hiddenByPath = {};
  var hiddenByName = {};
  var hiddenEntries = [];

  for (var k = 0; k < hiddenFiles.length; k++) {
    var hf = hiddenFiles[k];
    if (hf.isFolder === false) {
      var hFullPath = (hf.path ? hf.path + '/' : '') + hf.filename;
      hiddenByPath[hFullPath] = true;
      hiddenByName[hf.filename] = true;
      hiddenEntries.push({filename: hFullPath, content: hf.content});
    }
  }

  var filteredUserFiles = result.filter(function(uf) {
    var ufn = uf.filename || '';
    var uBase = ufn.split('/').pop();
    return !hiddenByPath[ufn] && !hiddenByName[uBase];
  });

  return filteredUserFiles.concat(hiddenEntries);
};


/**
 * Given an input string, the function checks if the string has
 * test-result pattern like '<!--@test=0;0;0;-->' and returns the
 * a new string that has the input without the pattern in front.
 * @param input some string, typcially generated by running a user program
 */
var removeTestResult = function(input) {

  var _result = input;

  // first we check for the result-string at the end

  // pattern to search for a result string at the end of the input
  var _endPattern = /<!--@test=\d*(\.\d+)?;\d*(\.\d+)?;\d*(\.\d+)?;?-->\n*$/;
  // check for a match
  var _endMatch = input.match(_endPattern); // will be null if not match is found

  if(_endMatch !== null) {
    // found a result string; get the length and remove it from the result
    _result = _result.slice(0, -(_endMatch[0].length));
  }


  // next we check for the result-string at the beginning

  // the pattern to check in the beginning
  var _beginPattern = /^<!--@test=\d*(\.\d+)?;\d*(\.\d+)?;\d*(\.\d+)?;?-->/;
  // check for a match
  var _beginMatch = input.match(_beginPattern);

  if(_beginMatch !== null) {
    // found a result string at the beginning of the input
    _result =  _result.slice(_beginMatch[0].length);
  }

  return _result;
};


/**
 * Extracts the results 0,0,0 from a string that start with with the pattern '<!--@test=0;0;0;-->'
 * @param input the string that from which to extract the results
 * @return {*} an array that contains the results or an empty array if the pattern can't be found
 */
var extractTestResult = function(input) {

  /** Helper function to extract the grades from a result string */
  var getResultArray = function(resultString) {
    // remove the prefix part (<!--@test=) and the postfix part (-->)
    var _resultString = resultString.substring(10, resultString.length - 3);
    // return the array with the individual grades
    return _resultString.split(';');
  };

  // pattern to search for a result string at the end of the input
  var _endPattern = /<!--@test=\d*(\.\d+)?;\d*(\.\d+)?;\d*(\.\d+)?;?-->(\r\n|\n)*$/;
  // check for a match
  var _endMatch = input.match(_endPattern); // will be null if not match is found

  if(_endMatch !== null) {
    // found a result string, extract the grade and test results and return as array
    return getResultArray(_endMatch[0]);
  }
  else {
    // there was no result string at the end; for legacy reasons we now check at the beginning of input string
    // NOTE: this 'else' part could be deleted if all projects have the result string at the end

    // the pattern to check in the beginning
    var _beginPattern = /^<!--@test=\d*(\.\d+)?;\d*(\.\d+)?;\d*(\.\d+)?;?-->/;
    // check for a match
    var _beginMatch = input.match(_beginPattern);

    if(_beginMatch !== null) {
      // found a result string at the beginning of the input
      return getResultArray(_beginMatch[0]);
    }
  }

  // found no matches for a result string, thus return an empty array
  return [];
};


/**
 * Given a full description the function returnes a shortened version.
 * @param fullProjectDescription the full description string (if null, the function returns an empty string).
 * @param shortLength the length of the shortened version
 * @return {String} the shortened description
 */
var getShortProjectDescription = function(fullProjectDescription, shortLength) {

  // if the description we got is null, we return an empty string; otherwise
  // we might return the full description, especially if it's shorter than 'shortLength'
  var result = fullProjectDescription === null ? '' : fullProjectDescription;

  // if the project has a description, we might have to modify it to be short enough
  if (fullProjectDescription !== null && fullProjectDescription.length > shortLength) {
    // the description is too long so we first cut it down to 250 characters
    result = fullProjectDescription.substring(0, shortLength - 1);
    // next, we try to find the last space character
    var lastSpace = result.lastIndexOf(' ');
    // now we shorten the string until that character so we don't have dangling words
    result = result.substring(0, lastSpace) + ' ...';
  }

  return result;
};


/**
 *
 * @param _fileArray
 * @return {{fileSet: *, lastUId: number}}
 */
var recalculateUniqueIds = function(_fileArray) {

  var fileArray = _fileArray;

  var pathToIdMap = {};

  var uniqueId = 1;

  pathToIdMap[''] = -1;
  pathToIdMap['Root'] = 0;

  // first, we need to sort the fileArray by the number of occurrences of '/' in the path
  // any sub-folder must have a higher uniqueId than it's parent-folder; that's an assumption by the ProjectFactory
  fileArray.sort(function compare(a, b) {

    var countA = (a.path.match(/\//g) || []).length;
    var countB = (b.path.match(/\//g) || []).length;

    if (countA < countB) //a is less than b by some ordering criterion
      return -1;
    if (countA > countB)//a is greater than b by the ordering criterion)
      return 1;
    // a must be equal to b
    return 0;
  });

  for(var i = 0; i < fileArray.length; i++) {

    if (fileArray[i].isFolder && fileArray[i].path.length > 0) {

      // give the folder a uniqueId
      fileArray[i].uniqueId = uniqueId;

      // how the path of the folder maps to the uniqueId
      pathToIdMap[fileArray[i].path + '/' + fileArray[i].filename] = uniqueId;

      // increase the uniqueId
      uniqueId++;
    }
  }

  // at this point, all folders have a uniqueId and we can look it up based on the path


  for (var i = 0; i < fileArray.length; i++) {

    if (!(fileArray[i].isFolder)) {
      // we're looking at a file; need to give it a uniqueId
      fileArray[i].uniqueId = uniqueId;

      // increase the uniqueId
      uniqueId++;
    }

    if(fileArray[i].uniqueId !== 0) { // don't set the parentUId for the root folder (root folder has no empty path and parentUId of -1)
      fileArray[i].parentUId = pathToIdMap[fileArray[i].path];
    }

  }

  return {fileSet: fileArray, lastUId: uniqueId};
};


/**
 * Clones an existing project (including all files and settings) and sets usernameOfCloner as owner.
 * @param projectId the id of the source project to clone
 * @param usernameOfCloner the username of the user who will own the cloned project
 * @param customProjectName optional custom name for the cloned project
 * @returns {Promise} resolves to the newly created project instance
 */
var cloneProject = function(projectId, usernameOfCloner, customProjectName) {
  var _newPrj = null;
  var _sourceFiles = [];

  return isProjectStaff(projectId, usernameOfCloner)
    .then(function(isStaff) {
      if (!isStaff) {
        return Promise.reject({statusCode: 403, msg: 'Forbidden: Only project Owners and TAs can clone this project.'});
      }

      return db.Project
        .find({
          where: {id: projectId},
          include: [
            {model: db.File, as: 'fileSet'}
          ]
        });
    })
    .then(function(sourcePrj) {
      if (!sourcePrj) {
        return Promise.reject({statusCode: 404, msg: 'Source project not found.'});
      }

      _sourceFiles = sourcePrj.fileSet || [];
      var clonedName = (customProjectName && typeof customProjectName === 'string' && customProjectName.trim().length > 0)
        ? customProjectName.trim()
        : (sourcePrj.projectname + ' (Copy)');

      var newPrjData = {
        projectname: clonedName,
        language: sourcePrj.language,
        description: sourcePrj.description,
        lastUId: sourcePrj.lastUId,
        code: sourcePrj.code,
        isPrivate: sourcePrj.isPrivate,
        isSubmissionAllowed: sourcePrj.isSubmissionAllowed,
        isTimeRestricted: sourcePrj.isTimeRestricted,
        timeRestricitonStart: sourcePrj.timeRestricitonStart,
        timeRestrictionEnd: sourcePrj.timeRestrictionEnd,
        isLtiAllowed: sourcePrj.isLtiAllowed,
        ltiKey: sourcePrj.ltiKey,
        ltiSecret: sourcePrj.ltiSecret
      };

      return db.Project.create(newPrjData);
    })
    .then(function(newPrj) {
      _newPrj = newPrj;

      var filePromises = [];
      for (var i = 0; i < _sourceFiles.length; i++) {
        var f = _sourceFiles[i];
        filePromises.push(
          db.File.create({
            filename: f.filename,
            path: f.path,
            uniqueId: f.uniqueId,
            parentUId: f.parentUId,
            isFolder: f.isFolder,
            content: f.content,
            isHidden: Boolean(f.isHidden)
          })
        );
      }

      return Promise.all(filePromises);
    })
    .then(function(createdFiles) {
      return _newPrj.setFileSet(createdFiles);
    })
    .then(function() {
      return db.User.find({where: {username: usernameOfCloner}});
    })
    .then(function(user) {
      if (!user) {
        return Promise.reject({statusCode: 404, msg: 'User not found.'});
      }
      return _newPrj.setOwnerSet([user])
        .then(function() {
          // Auto-assign TAs for this instructor (Solution 1)
          return db.InstructorTa.findAll({where: {instructorId: user.id}})
            .then(function(instructorTas) {
              if (instructorTas && instructorTas.length > 0) {
                var taIds = instructorTas.map(function(it) { return it.taId; });
                return db.User.findAll({where: {id: {in: taIds}}})
                  .then(function(taUsers) {
                    return _newPrj.setTaSet(taUsers);
                  });
              }
            })
            .catch(function(err) {
              console.log('Error auto-assigning TAs in cloneProject:', err);
            });
        });
    })
    .then(function() {
      return _newPrj;
    });
};


/**
 * Returns all projects where the given userId is a TA (directly in ProjectsTAs or via InstructorTas),
 * excluding any project IDs passed in excludeProjectIds.
 */
var getTaProjectsForUser = function(userId, excludeProjectIds) {
  var sql =
    'SELECT DISTINCT pId FROM (' +
    '  SELECT ProjectId as pId FROM ProjectsTAs WHERE UserId = ? ' +
    '  UNION ' +
    '  SELECT po.ProjectId as pId FROM ProjectsOwners po ' +
    '  INNER JOIN InstructorTas it ON po.UserId = it.instructorId ' +
    '  WHERE it.taId = ?' +
    ') as taProjects';

  return db.sequelize.query(sql, { replacements: [userId, userId], raw: true })
    .then(function(res) {
      var rows = (Array.isArray(res) && Array.isArray(res[0])) ? res[0] : res;
      var ids = (rows || []).map(function(r) { return r.pId; });
      if (excludeProjectIds && excludeProjectIds.length > 0) {
        var excludeMap = {};
        excludeProjectIds.forEach(function(id) { excludeMap[id] = true; });
        ids = ids.filter(function(id) { return !excludeMap[id]; });
      }
      if (ids.length === 0) {
        return [];
      }
      return db.Project.findAll({
        where: { id: { in: ids } },
        include: [
          { model: db.User, as: 'ownerSet', attributes: ['username'] }
        ],
        attributes: ['id', 'projectname', 'language', 'description', 'createdAt', 'isPrivate']
      });
    })
    .catch(function(err) {
      console.error('Error in getTaProjectsForUser:', err);
      return [];
    });
};


// export the service functions
exports.isValidProjectId = isValidProjectId;
exports.isPublicProject = isPublicProject;
exports.getProjectOwners = getProjectOwners;
exports.getProjectTAs = getProjectTAs;
exports.getProjectUsers = getProjectUsers;
exports.isProjectOwner = isProjectOwner;
exports.isProjectTA = isProjectTA;
exports.isProjectStaff = isProjectStaff;
exports.isProjectUser = isProjectUser;
exports.isProjectOwnerOrUser = isProjectOwnerOrUser;
exports.setUsersOfProject = setUsersOfProject;
exports.setUsersAsOwners = setUsersAsOwners;
exports.setUsersAsTAs = setUsersAsTAs;
exports.setUsersAsUsers = setUsersAsUsers;
exports.addNewFiles = addNewFiles;
exports.updateExistingFiles = updateExistingFiles;
exports.removeFilesFromProject = removeFilesFromProject;
exports.getAllHiddenFilesOfProject = getAllHiddenFilesOfProject;
exports.removeTestResult = removeTestResult;
exports.extractTestResult = extractTestResult;
exports.getCombinedFiles = getCombinedFiles;
exports.getShortProjectDescription = getShortProjectDescription;
exports.recalculateUniqueIds = recalculateUniqueIds;
exports.partitionFilesByVisibility = partitionFilesByVisibility;
exports.cloneProject = cloneProject;
exports.getTaProjectsForUser = getTaProjectsForUser;
