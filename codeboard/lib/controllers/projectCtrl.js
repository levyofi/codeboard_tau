'use strict';

/**
 *
 * Created by haches on 6/9/14.
 *
 * The controller for handling requests related
 * to a project.
 *
 *
 */

var db = require('../models'),
  util = require('util'),
  _ = require('lodash'),
  Sequelize = require('sequelize'),
  Promise = require('bluebird'),
  oauthSignature = require('oauth-signature'),
  projectSrv = require('../services/projectSrv.js'),
  submissionSrv = require('../services/submissionSrv.js'),
  ltiSrv = require('../services/ltiSrv.js'),
  templateSrv = require('../services/templateSrv.js'),
  mantraSrv = require('../services/mantraSrv.js'),
  testingSrv = require('../services/testingSrv.js'),
  toolSrv = require('../services/toolSrv.js'),
  logSrv = require('../services/logSrv.js'),
  config = require('../config/config.js'),
  fs = require('fs'),
  path = require('path');


/**
 * Function that only returns the information the current user is an authorized owner
 * of the project. Will return a 204 status code.
 *
 * Requires: mw.isValidProjectId && mw.isAuth && mw.isOwner
 */
var isAuthorizedOwner = function (req, res) {
  // we return a success but no data
  res.status(204).end();
};


var getAllProjects = function (req, res) {

  // determine the limit and the offset based on the query arguments
  // the offset determines at which row of the result we start
  // the limit determines how many rows (starting at offset + 1) are returned

  // optional query value that allows the user to filter based on a search term; default is empt
  var search = req.param('search', '');
  // optional query value for the page that should be displayed; default is 1
  var page = req.param('page', 1);
  // optional query parameter that sets how many results should (at maximum) be returned per page
  var limit_num_rows = req.param('per_page', 10);


  // we split the search string into separate words and concatenate the for the db query
  var searchTerms = search.split(' ');

  // we construct an where clause that enusre we find public projects that match the search terms
  var whereClause = [{isPrivate: false}];

  // all search terms need to be conncatenated; each term is disjoint on projectname, language, description
  for (var i = 0; i < searchTerms.length; i++) {

    var w = Sequelize.or(
      {projectname: {like: '%' + searchTerms[i] + '%'}},
      {description: {like: '%' + searchTerms[i] + '%'}},
      {language: {like: '%' + searchTerms[i] + '%'}}
    );

    // add the w expression to the where clause
    whereClause.push(w);
  }

  db.Project
    .findAndCountAll( {
      attributes: ['id', 'projectname', 'description', 'language', 'createdAt'],
      where: whereClause,
      offset: (page - 1) * limit_num_rows, //calculate the offset based on the current page
      limit: limit_num_rows
    })
    .then(function(result) {

      // because of find all the result shouldn't be null but rather an array of lenght 0
      if(result === null || result.rows.length === 0) {

        res.json(422, {
          status: '422',
          msg: 'There are no public projects that match all provided search terms.',
          searchTerms: searchTerms
        });

      } else {

        // the payload object we'll send back
        var resultPayload = {
          // number of projects that match the search criteria
          count: result.count,
          // array where an element is the project data to display
          projects: [],
          // by default we say there's no next project data to request
          hasNext: false,
          // the default uri in case someone makes a next request
          next: '/api/projects'
        };

        // determine if there's next project data that can be requested
        if (result.count > page * limit_num_rows) {
          resultPayload.hasNext = true;
          resultPayload.next = '/api/projects?'
            + 'page=' + (parseInt(page) + 1)
            + (search.length == 0 ? '' : '&search=' + encodeURIComponent(search));
        }

        // put together the data for each project
        for(var i = 0; i < result.rows.length; i++) {

          // data of a project
          var projectData = {
            id: result.rows[i].id,
            projectname: result.rows[i].projectname,
            language: result.rows[i].language,
            createdAt: result.rows[i].createdAt,
            description: projectSrv.getShortProjectDescription(result.rows[i].description, 250)
          };

          // add the project's data to the payload array
          resultPayload.projects.push(projectData);
        }

        res.json(200, resultPayload);
      }
    });
};


/**
 * Handles requests for featured projects. Returns a json object that
 * contains a json array with project data.
 */
var getAllFeaturedProjects = function (req, res) {

  //console.log('Invoke featured');


  db.Project
    .findAll( {
      attributes: ['id', 'projectname', 'description', 'language', 'createdAt'],
      where: {
        isPrivate: false,
        id: [8448, 8450, 8451, 8453, 8455, 8456, 8459] // TODO: here we're hard-coding which projects are featured ones
      }
    })
    .then(function(result) {

      // because of find all the result shouldn't be null but rather an array of length 0
      if(result === null || result.length === 0) {

        res.json(200, {
          status: '200',
          msg: 'There are no featured projects.',
          projects: []
        });

      } else {

        // the payload object we'll send back
        var resultPayload = {
          // array where an element is the project data to display
          projects: []
        };

        for(var i = 0; i < result.length; i++) {

          // data of a project
          var projectData = {
            id: result[i].id,
            projectname: result[i].projectname,
            language: result[i].language,
            createdAt: result[i].createdAt,
            description: projectSrv.getShortProjectDescription(result[i].description, 250)
          };

          // add the project's data to the payload array
          resultPayload.projects.push(projectData);
        }

        res.json(200, resultPayload);
      }
    });
};


/**
 * Returns the data that is relevant for the settings of a project.
 * Assumes: user is authenticated, user is project owner
 */
var getProjectSettings = function (req, res) {

  // extract the id from the route
  var projectId = req.params.projectId;

  db.Project
    .find(
    {
      where: {id: projectId},
      attributes: ['id', 'projectname', 'description', 'language', 'code', 'isPrivate', 'isSubmissionAllowed', 'isLtiAllowed', 'ltiKey', 'ltiSecret'],
      include: [
        {
          model: db.User, as: 'ownerSet',
          attributes: ['username']
        },
        {
          model: db.User, as: 'userSet',
          attributes: ['username']
        }
      ]
    })
    .then(function (prj) {
      logSrv.addPageLog(logSrv.events.accessProjectProfileEvent(req));
      res.json(200, prj);
    })
    .error(function (err) {
      res.send(500);
    });
};


var getProjectSummary = function (req, res) {

  // extract the id from the url
  var projectId = req.params.projectId;

  db.Project
    .findAll( {
      attributes: ['id', 'projectname', 'description', 'language', 'isPrivate', 'createdAt'],
      where: {id: projectId},
      include: [
        {model: db.User, as: 'ownerSet', attributes: ['username']}
      ]
    })
    .then(function(result) {

      // because of find all the result shouldn't be null but rather an array of length 0
      if(result !== null && result.length > 0) {
        var prjData = result[0].toJSON();
        var username = req.user ? req.user.username : null;
        if (!username) {
          return res.json(200, prjData);
        }
        return projectSrv.isProjectStaff(projectId, username)
          .then(function(isStaff) {
            prjData.isStaff = isStaff;
            res.json(200, prjData);
          })
          .catch(function() {
            res.json(200, prjData);
          });
      }
      else {
        res.json(404, {msg: 'Project not found.'});
      }
    });
};


/**
 * Returns a full project, i.e. including the files that belong to it, for displaying in the IDE.
 * Assumes: the projectId in the route is valid
 */
var getFullProject = function (req, res) {

  // extract the id from the route
  var projectId = req.params.projectId;

  // if project id doesn't exist, show 404
  db.Project
    .find(
    {
      where: {id: projectId},
      attributes: ['projectname', 'language', 'description', 'lastUId', 'isSubmissionAllowed'],
      include: [
        {model: db.File, as: 'fileSet'}
      ]
    }
  )
    .then(function (prj) {
      if (prj === null)
        res.send(404, {message: 'The project does not exist.'});
      else {
        /* logging */
        logSrv.addPageLog(logSrv.events.openFullProjectEvent(req));
        /* end of logging */

        // set the role of the user (owner or ta)
        var username = req.user ? req.user.username : null;
        return projectSrv.isProjectOwner(projectId, username)
          .then(function(isOwner) {
            prj.dataValues.userRole = isOwner ? 'owner' : 'ta';
            res.json(200, prj);
          })
          .catch(function(err) {
            console.error('Error determining role in getFullProject:', err);
            prj.dataValues.userRole = 'owner';
            res.json(200, prj);
          });
      }

    })
    .catch(function(err) {
      console.error('Error in getFullProject:', err);
      res.json(500, {msg: 'Error loading project.'});
    });
};


/**
 * Returns a limited project, i.e. with files but without files that are marked as hidden.
 * Assumes: the projectId in the route is valid
 */
var getLimitedProject = function (req, res) {

  // extract the id from the route
  var projectId = req.params.projectId;

  // if project id doesn't exist, show 404
  db.Project
    .findAll(
    {
      where: {id: projectId},
      attributes: ['projectname', 'language', 'description', 'lastUId', 'isSubmissionAllowed'],
      include: [
        {model: db.File, as: 'fileSet'}
      ]
    }
  )
    .then(function (prj) {
      if (prj === null || prj.length == 0)
        res.send(404, {message: 'The project does not exist.'});
      else {

        /* logging */
        logSrv.addPageLog(logSrv.events.openLimitedProjectEvent(req));
        /* end of logging */

        // filter out files that are hidden OR whose ancestor folders are hidden
        var partition = projectSrv.partitionFilesByVisibility(prj[0].fileSet);
        prj[0].fileSet = partition.visible;
        prj[0].dataValues.fileSet = partition.visible;

        // set the role of the user
        prj[0].dataValues.userRole = 'user';
        res.json(200, prj[0]);
      }
    })
    .catch(function(err) {
      console.error('Error in getLimitedProject:', err);
      res.json(500, {msg: 'Error loading project.'});
    });
};


/**
 * Get the version of a project as stored by a user (who's not the owner).
 * The user is identified via the auth cookie and NOT via the parameter :userId in the Url.
 * Assume: valid projectId
 * Assume: user is authenticated
 */
var getUserProject = function(req, res) {

  // Note: we actually don't use the :username from the Url.
  // The user is identified via the authorization cookie.
  // That also gives us direct access to the user's id which we use to lookup the user's version of the project.

  var projectId = req.params.projectId;
  var userId = req.user.id;

  return db.UserProject
    .find({
      where: {projectId: projectId, userId: userId}
    }).
    then(function(userProject) {

      if(userProject) {

        // send back the user's version of the project
        res.json(200, {
          project: {
            lastUId: userProject.lastUId
          },
          files: JSON.parse(userProject.files)
        });
      } else {
        // no project found, so we return a 404
        res.json(404, {msg: "The current user doesn't have a version stored for project " + projectId});
      }
    });
};



/**
 * Function to update the settings of a project.
 * Requires: user is authenticated, user is project owner.
 */
var putProjectSettings = function (req, res) {

  // first we validate the req
  req.checkBody('projectname', 'The projectname may not be empty.').notEmpty();
  req.checkBody('language', 'The project language may not be empty.').notEmpty();
  req.checkBody('isPrivate', 'The private value must be true or false.').notEmpty();
  req.checkBody('ownerSet', 'The set of owners may not be empty.').notEmpty();

  // if the validation fails, return immediately
  var valErrors = req.validationErrors();
  if (valErrors) {
    res.send(400, 'There have been validation errors: ' + util.inspect(valErrors));
    return;
  }


  // get the projectId
  var projectId = req.params.projectId;

  // find and update the project
  db.Project
    .find({where: {id: projectId}})
    .then(function (prj) {

      return prj.updateAttributes({
        projectname: req.body.projectname,
        description: req.body.description,
        language: req.body.language,
        isPrivate: req.body.isPrivate,
        isSubmissionAllowed: req.body.isSubmissionAllowed,
        isLtiAllowed: req.body.isLtiAllowed,
        ltiKey: req.body.ltiKey,
        ltiSecret: req.body.ltiSecret
      });
    })
    .then(function (prj) {
      // update the association for owners
      return projectSrv.setUsersAsOwners(prj, req.body.ownerSet);
    })
    .then(function (prj) {
      // update the association for users
      return projectSrv.setUsersAsUsers(prj, req.body.userSet);
    })
    .then(function () {
      logSrv.addPageLog(logSrv.events.updateProjectProfileEvent(req));
      res.json(200, {message: 'Project data saved.'});
    })
    .error(function (err) {
      res.json(500, {message: 'Error while saving project data.'});
    });
};


/**
 * Deletes a project.
 * Assumes: a valid projectId
 * Assumes: the user calling has the right to delete a project (e.g. is the owner)
 */
var deleteProject = function(req, res) {

  // get the projectId from the request
  var projectId = req.params.projectId;


  // TODO: the sequelize destroy() will delete a project and it's associated files
  // but it does not clean up the projectsOwners table or the projectsUsers table
  // this might be a bug that fixed in a newer version with onDelete: 'CASCADE'
  // TODO: test once upgrade to newer sequelizejs version

   db.Project
     .find(projectId)
     .then(function(prj){
       // note: it's save to assume that the project exists because the route middelware checks it
       // delete the project
       return prj.destroy();
     })
     .then(function() {

       // the project was deleted successfully
       res.json(200, {msg: 'Project deletion successful.'});
     })
     .catch(function(err) {
       console.log(err);

       res.json(500, {msg: 'Failure while trying to delete the project.'});
     });
};


/**
 * Creates a new project for the authenticated user.
 * Assumes: user is authenticated
 */
var createProjectForUser = function (req, res) {

  /* the username of the authenticated user */
  var username = req.user.username;

  // TODO: we might wanna do some validation of the input,


  templateSrv.createProjectFromTemplate(
      req.body.projectname,
      req.body.description,
      req.body.language,
      req.body.isPrivate,
      req.user.username
    )
    .then(function (idOfNewProject) {
      if (idOfNewProject !== -1) {
        logSrv.addPageLog(logSrv.events.createProjectEvent(req, idOfNewProject ));
        res.json(201, {message: 'Successfully created project.', id: idOfNewProject});
      }
      else {
        logSrv.addPageLog(logSrv.events.failedCreateProjectEvent(req));
        res.send(500);
      }
    });
};


/**
 * Clones an existing project for the authenticated user (must be Owner or TA of the source project).
 * Assumes: valid projectId, user is authenticated, user is Owner or TA (mw.isOwnerOrTa)
 */
var cloneProject = function (req, res) {
  var projectId = req.params.projectId;
  var username = req.user.username;
  var customProjectName = req.body && req.body.projectname ? req.body.projectname : null;

  projectSrv.cloneProject(projectId, username, customProjectName)
    .then(function (newProject) {
      logSrv.addPageLog(logSrv.events.createProjectEvent(req, newProject.id));
      res.json(201, {
        message: 'Successfully cloned project.',
        id: newProject.id,
        projectname: newProject.projectname
      });
    })
    .catch(function (err) {
      console.error('Error cloning project:', err);
      logSrv.addPageLog(logSrv.events.failedCreateProjectEvent(req));
      var status = (err && err.statusCode) ? err.statusCode : 500;
      res.json(status, {message: (err && err.msg) ? err.msg : 'Error while cloning the project.'});
    });
};


/**
 * Updates a project that is identified through the :projectId in the URL.
 * @param req must have at least the properties 'files' with an array of files and 'project' that has information
 * about the 'lastUId'. Note that the function expects the files array to represent the full project. Files that
 * are not part of the request are treated as if they were deleted by the user and will be deleted from the database.
 * @param res a json response which is either 200 or 500
 */
var putProject = function (req, res) {

  // get the projectId
  var projectId = req.params.projectId;

  // variable to keep a reference to the project beyond the callback scope
  var project;

  // first we need to find out all the ids of the files that belong to project
  db.Project
    .find({
      where: {id: projectId},
      include: [
        {model: db.File, as: 'fileSet', attributes: ['id']}
      ]
    })
    .then(function (prj) {

      // store a reference to the project
      project = prj;

      // get all the ids of the files associate with the project
      var currentFileIds = [];
      for (var i in prj.fileSet)
        currentFileIds.push(prj.fileSet[i].dataValues.id);

      // get the file ids that are send with the request and have 'id > 0', i.e. they are an update of a file in the db
      var fileIdsInReq = [];
      for (var i in req.body.files)
        if (req.body.files[i].id > 0) fileIdsInReq.push(req.body.files[i].id);

      // get the ids that need to be deleted from the database by getting the set of file ids that are missing from the request
      var fileIdsToDelete = _.difference(currentFileIds, fileIdsInReq);

      // delete the files
      return projectSrv.removeFilesFromProject(fileIdsToDelete, project);
    })
    .then(function () {

      // the files that are part of the request and have 'id > 0', i.e. they belong to a file in the db and should be updated
      var filesToUpdate = [];
      for (var i in req.body.files)
        if (req.body.files[i].id > 0) filesToUpdate.push(req.body.files[i]);

      // update the files that need to be updated
      return projectSrv.updateExistingFiles(filesToUpdate, project);
    })
    .then(function () {

      // the files that need to be newly created
      var newFiles = [];
      for (var i in req.body.files)
        if (req.body.files[i].id < 0) newFiles.push(req.body.files[i]);

      // create the files that need to be created
      return projectSrv.addNewFiles(newFiles, project);

    })
    .then(function () {

      // we need to update the lastUId that was send as part of the request
      return project.updateAttributes({lastUId: req.body.project.lastUId});
    })
    .then(function () {
      res.json(200, {message: 'Project successfully updated.'});
    })
    .error(function (err) {
      console.log(err);
      res.json(500, {message: 'Error while updating the project.'});
    });
};


/**
 * Save a a version of a project for a user (but not the owner of the project).
 * Assumes: a valid projectId
 * Assumes: the user is authenticated
 * Assumes: request body has lastUId info and files array
 */
var putProjectForUser = function (req, res) {

  // get the projectId
  var projectId = req.params.projectId;

  // get the user id?
  var userId = req.user.id;

  // if the user already has a saved version of the project we need to update it
  // otherwise we need to create a new saved version for the user
  return db.UserProject
    .findOrCreate({
      where: {projectId: projectId, userId: userId},
      defaults: {lastUId: req.body.project.lastUId, files: JSON.stringify(req.body.files)}
    }).spread(function(userProject, created){

      var responseMsg = 'User project successfully saved.';

      if(created) {
        // there was no entry yet so a new one was created
        // send a 201 response that the user's project has been stored
        res.json(201, {msg: responseMsg});

      } else {
        // there's already a version saved by the user, we updated it
        userProject.lastUId = req.body.project.lastUId;
        userProject.files = JSON.stringify(req.body.files);

        userProject.save().then(function() {
          // send response that user project was updated
          res.json(200, {msg: responseMsg});
        });
      }
    });
};


/**
 * Returns the projects for a user.
 * Depending if the user is looking at his own profile, a different set
 * of information is returned than when looking at some other users profile.
 */
var getUserProjects = function (req, res) {

  // the part of the URI that has the user name
  var requestedUser = req.params.username;

  if (req.isAuthenticated() && requestedUser === req.user.username) {
    // the user is authenticated and wants his own projects

    // Note: this query returns more information than we want to return to the user.
    // But apparently that's okay for sequelize. If we don't want to user to see it,
    // we have to filter it before sending it to the client.
    // https://github.com/sequelize/sequelize/issues/1702

    db.User.find({
      attributes: ['id', 'username', 'emailPublic', 'name', 'url', 'location', 'institution', 'imageUrl'],
      where: {username: req.user.username},
      include: [
        {
          model: db.Project, as: 'ownerSet',
          include: [
            {model: db.User, as: 'ownerSet', attributes: ['username']}
            //{model: db.User, as: 'userSet', attributes: ['username']} // we no longer show the list of users; it makes the query too slow
          ],
          attributes: ['id', 'projectname', 'language', 'description', 'createdAt', 'isPrivate']
        },
        {
          model: db.Project, as: 'userSet',
          include: [
            {model: db.User, as: 'ownerSet', attributes: ['username']}
            //{model: db.User, as: 'userSet', attributes: ['username']} // we no longer show the list of users; it makes the query too slow
          ],
          attributes: ['id', 'projectname', 'language', 'description', 'createdAt', 'isPrivate']
        }
      ]
    }).then(function (usr) {
        // it should be safe to assume that user!== null because otherwise the user would not be authenticated
        // thus we can directly create the object for returning
        var usrData = usr.toJSON();
        usrData.isSelf = true;
        var ownedIds = (usrData.ownerSet || []).map(function(p) { return p.id; });
        return projectSrv.getTaProjectsForUser(usr.id, ownedIds)
          .then(function (taProjects) {
            usrData.taSet = taProjects || [];
            res.json(200, usrData);
          });
      }).error(function (err) {
        console.log(err);
        res.json(500, {message: 'Server error.'});
      });
  }
  else {
    // Users are not permitted to view other specific users' profiles or projects
    res.send(401);
  }
};


/**
 * Executes an action (e.g. 'compile', 'run') on a project.
 * Because the caller has limited access to the project, the request will be merged with additional files or
 * data that is need to execute the requested action.
 * Assumes: projectId identifies a valid project
 * @param req request containing the files, the action etc.
 * @param res response that will be returned to the caller
 */
var runLimitedActionOnProgram = function (req, res) {

  // not all actions require to have the additional files, e.g. a 'run' action does not need it.
  // we introduce a condition here to check what the action is and act accordingly; is there a better way?

  // the id of project
  var projectId = req.params.projectId;


  if(req.body.action === 'compile' || req.body.action === 'test' || req.body.action === 'tool' ) {
    // get additional files that are need to run the project (e.g. hidden files)
    projectSrv
      .getAllHiddenFilesOfProject(projectId, false)
      .then(function (hiddenFileSet) {

        // combine the files send by the user with any hidden files
        req.body.files = projectSrv.getCombinedFiles(hiddenFileSet, req.body.files);
        _runActionOnProject(req, res, false);
      });
  }
  else {
    _runActionOnProject(req, res, false);
  }
};


var _injectDebugWatch = function(data, isStaffAction) {
  if (!data.files || !Array.isArray(data.files)) {
    data.files = [];
  }

  // 1. Determine prefix and extract original MainFileForRunning
  var origMain = 'main.py';
  var configObj = {};
  var coboPathPrefix = 'Root/';

  // Scan files to find any codeboard.json
  for (var i = 0; i < data.files.length; i++) {
    var fn = data.files[i].filename || '';
    if (fn.indexOf('codeboard.json') !== -1) {
      if (fn.indexOf('/Root/') !== -1) {
        coboPathPrefix = '/Root/';
      } else if (fn.indexOf('Root/') !== -1) {
        coboPathPrefix = 'Root/';
      } else {
        coboPathPrefix = '';
      }
      if (data.files[i].content) {
        try {
          var parsed = JSON.parse(data.files[i].content);
          if (parsed && typeof parsed === 'object') {
            configObj = parsed;
            if (parsed.MainFileForRunning) {
              origMain = parsed.MainFileForRunning;
            }
          }
        } catch (e) {
          // ignore json parse error
        }
      }
    }
  }

  // Ensure origMain always strictly resolves to main.py, never to a test file
  var origMainClean = origMain.replace(/^[./]+/, '').toLowerCase();
  if (!origMainClean.endsWith('main.py') || origMainClean.indexOf('test') !== -1) {
    // Search data.files for the actual main.py
    var foundMain = null;
    for (var m = 0; m < data.files.length; m++) {
      var mfn = data.files[m].filename || '';
      var mfnLower = mfn.toLowerCase();
      if (mfnLower.indexOf('test') === -1 && (mfnLower.endsWith('/main.py') || mfnLower === 'main.py')) {
        foundMain = mfn;
        break;
      }
    }
    if (foundMain) {
      origMain = (foundMain.indexOf('./') === 0) ? foundMain : ('./' + foundMain);
    } else {
      origMain = './Root/src/main.py';
    }
  }

  // Record original target
  configObj.TargetFileForRunning = origMain;

  var isInteractiveRepl = Boolean(isStaffAction && data.interactiveRepl);
  delete data.interactiveRepl;
  var isInteractive = !isInteractiveRepl && !!data.debugInteractive;
  var runnerScriptName = isInteractiveRepl ? 'cobo_interactive.py' : (isInteractive ? 'cobo_debug.py' : 'cobo_watch.py');

  if (isInteractive) {
    configObj.DebugInteractive = true;
    configObj.DebugBreakpoints = Array.isArray(data.debugBreakpoints) ? data.debugBreakpoints : [];
  }

  // For Python, Mantra's python.js prepends './Root/' to MainFileForRunning:
  // var cmd = 'python ./Root/' + aCodeboardConfig.MainFileForRunning;
  if (data.language === 'Python') {
    configObj.MainFileForRunning = runnerScriptName;
  } else {
    // For Python-UnitTest
    if (origMain.indexOf('./Root/') === 0) {
      configObj.MainFileForRunning = './Root/' + runnerScriptName;
    } else if (origMain.indexOf('Root/') === 0) {
      configObj.MainFileForRunning = 'Root/' + runnerScriptName;
    } else {
      configObj.MainFileForRunning = './Root/' + runnerScriptName;
    }
  }

  // 2. Remove any duplicate codeboard.json entries so only one clean config is sent
  var nonConfigFiles = [];
  for (var k = 0; k < data.files.length; k++) {
    var fname = data.files[k].filename || '';
    if (fname.indexOf('codeboard.json') === -1) {
      nonConfigFiles.push(data.files[k]);
    }
  }
  data.files = nonConfigFiles;

  // Add the single updated codeboard.json
  data.files.push({
    filename: coboPathPrefix + 'codeboard.json',
    content: JSON.stringify(configObj, null, 2)
  });

  // 3. Inject runner script (cobo_interactive.py, cobo_debug.py, or cobo_watch.py)
  var runnerCode = '';
  try {
    runnerCode = fs.readFileSync(path.join(__dirname, '../resources/' + runnerScriptName), 'utf8');
  } catch (err) {
    console.error('Error reading ' + runnerScriptName + ':', err);
  }

  var runnerFilename = coboPathPrefix + runnerScriptName;
  var runnerFileFound = false;
  for (var j = 0; j < data.files.length; j++) {
    if (data.files[j].filename && data.files[j].filename.indexOf(runnerScriptName) !== -1) {
      data.files[j].content = runnerCode;
      runnerFileFound = true;
      break;
    }
  }
  if (!runnerFileFound) {
    data.files.push({
      filename: runnerFilename,
      content: runnerCode
    });
  }
};

/**
 * Applies the extended lecture session timeout only when an authorized staff user
 * starts an interactive Python debug session in Lecture Mode or a staff Interactive REPL session.
 * Always strips client-supplied timeout overrides.
 */
var _applyLectureDebugTimeout = function(data, isStaffAction) {
  if (!data || typeof data !== 'object') {
    return;
  }
  var isLectureDebugRequested = Boolean(isStaffAction && data.lectureMode && data.debugInteractive);
  var isInteractiveReplRequested = Boolean(isStaffAction && data.interactiveRepl);
  delete data.sessionTimeout;
  delete data.lectureMode;
  if (!isStaffAction) {
    delete data.interactiveRepl;
  }

  if ((isLectureDebugRequested || isInteractiveReplRequested) && data.action === 'compile' && (data.language === 'Python' || data.language === 'Python-UnitTest')) {
    data.sessionTimeout = (config.mantra && config.mantra.lectureDebugSessionTimeoutSeconds) || 7200;
  }
};


/**
 * Executes an action (e.g. 'compile', 'run') on a project.
 * @param req request containing the files, the action etc.
 * @param res response that will be returned to the caller
 */
var runActionOnProject = function (req, res) {
  var projectId = req.params.projectId;
  if(req.body.action === 'compile' || req.body.action === 'test' || req.body.action === 'tool') {
    projectSrv
      .getAllHiddenFilesOfProject(projectId, false)
      .then(function (hiddenFileSet) {
        req.body.files = projectSrv.getCombinedFiles(hiddenFileSet, req.body.files, true);
        _runActionOnProject(req, res, true);
      })
      .catch(function(err) {
        _runActionOnProject(req, res, true);
      });
  } else {
    _runActionOnProject(req, res, true);
  }
};

/**
 * Post of a project; used for compilation, running, interfaceView, flatView, contractView,
 * classDescendants, classAncestors, classClients, classSuppliers, and featureCallers.
 * @param req req.body.action: action to perform
 * @param res
 * @param {boolean} [isStaffAction=false] whether the route verified owner/TA authorization
 */
var _runActionOnProject = function (req, res, isStaffAction) {

  // the payload of the request
  var data = req.body;

  // the actions that should be performed
  var action = data.action;

  _applyLectureDebugTimeout(data, isStaffAction);

  // inject cobo_interactive, cobo_watch, or cobo_debug for Python
  if (action === 'compile' && (data.language === 'Python' || data.language === 'Python-UnitTest')) {
    delete data.id; // force fresh run so watch variables and output are always cleanly captured
    _injectDebugWatch(data, isStaffAction);
  }

  // start the logs-timer to measure how long the request takes
  var start = logSrv.startTimer();


  if (action === 'compile') {
    mantraSrv.compile(data)
      .then(function(result) {
        logSrv.addActionLog(req, start, data, '');

        res.json(200, result);
      })
      .error(function (err) {
        // TODO: what and how are errors returned from the service?
        logSrv.addActionLog(req, start, data, " error compiling " + JSON.stringify(err));

        if(err && err.statusCode && err.msg) {
          res.json(err.statusCode, {output: err.msg});
        }
        else {
          res.json(500, {msg: 'Unknown error: ' + JSON.stringify(err)});
        }
      });
  }
  else if (action === 'test') {
    testingSrv.test(data, false)
      .then(function(result) {
        logSrv.addActionLog(req, start, data, '');
        res.send(result);
      }).
      error(function(err) {
        logSrv.addActionLog(req, start, data, " error testing " + JSON.stringify(err));
        res.send(500, err);
      });
  }
  else if (action === 'tool') {
    toolSrv.tool(data)
      .then(function(result) {
        logSrv.addActionLog(req, start, data, '');
        res.send(result);
      }).
      error(function(err) {
        // the toolSrv will return an error object {statusCode:, msg: }
        if(err && err.statusCode && err.msg) {
          logSrv.addActionLog(req, start, data, " error tool action " + JSON.stringify(err));
          res.status(err.statusCode).json({msg: err.msg});
        }
        else if(err && err.message && err.name) {
          // in case a connection to the server can't even be established
          res.status(500).json({msg: err.message});
        }
      });
  }
  else {
    mantraSrv
      .executeCommand(data)
      .then(function(result) {
        logSrv.addActionLog(req, start, data, '');

        // TODO: with the new WS Mantra, we no longer have access to resut. How could we remove the testResult now?
        // check if the output contains a test result and if yes, we should remove it before sending it to the user
        //result.output = projectSrv.removeTestResult(result.output);

        // send the cleaned result
        res.json(200, result);
      })
      .error(function (err) {
        // and error was returned, e.g. a 404 that the project with the given id could not be run
        logSrv.addActionLog(req, start, data, " error other action " + JSON.stringify(err));

        if(err && err.statusCode && err.msg) {
          res.json(err.statusCode, {msg: err.msg});
        }
        else {
          res.json(500, {msg: 'Unknown error: ' + JSON.stringify(err)});
        }

      });
  }
};


var startContainer = function startContainer (req, res, next) {

  mantraSrv.startContainer(req.url, req.params.mantraId, req.params.containerId)
    .then(function(result) {
      res.json(res.statusCode, {msg: res.msg});
    })
    .catch(function(err) {

      res.json(err.statusCode);
    });
};


var stopContainer = function stopContainer (req, res, next) {

  mantraSrv.stopContainer(req.url, req.params.mantraId, req.params.containerId)
    .then(function(result) {
      res.json(res.statusCode, {msg: res.msg});
    })
    .catch(function(err) {

      res.json(err.statusCode, {msg: 'Error'});
    });
};


/**
 * Handles the initial POST request that comes from an
 * LTI tool consumer. The request contains various information
 * that we persist in the database as an LtiSession.
 * If the caller does not authenticate as a valid LTI tool consumer or
 * the called project does not allow for LTI access, a 401 is returned.
 * Assumes: a :projectId in the route that is a valid project id
 */
var initLtiSession = function (req, res) {

  // the id of project
  var _projectId = req.params.projectId;
  console.log('initLtiSession incoming request: projectId=' + _projectId + ', method=' + req.method + ', host=' + req.get('host') + ', url=' + req.originalUrl);
  console.log('initLtiSession incoming req.body:', JSON.stringify(req.body));

  // the lti POST might have a query string such as: /lti/project/17?view=1.0-2.1
  // we want to forward the query string as part of our redirect
  // to do this we rely on Node 'url' package to get access to the unparsed query string (using expressjs we would only get the parsed version)
  // see also: http://expressjs.com/4x/api.html#req.originalUrl
  // see also: https://nodejs.org/api/http.html#http_message_url
  var queryString = require('url').parse(req.originalUrl).query;

  /**
   * Function to check if a request from an LTI request for a project is authorized.
   * @param req the request that was send by the LTI tool consumer (e.g. edX or Moodle)
   * @return {boolean} returns true it the oauth_signature matches with the LTI settings
   */
  var isRequestAuthorized = function (req, ltiSecret) {

    // get all the properties of the body, except for the one that's 'oauth_signature'
    var _parameters = {};

    for (var property in req.body) {
      if (property !== 'oauth_signature') {
        _parameters[property] = req.body[property];
      }
    }

    // for oauth we need the method that was used for this request
    var _httpMethod = req.method;

    // Note: usually we would get the protocol through 'req.protocol'; in production or behind a reverse proxy (e.g. Cloudflare) req.protocol might be http
    var forwardProto = req.headers['x-forwarded-proto'];
    var protocol = (forwardProto ? forwardProto.split(',')[0].trim() : null) || req.protocol;
    if ((process.env.NODE_ENV && process.env.NODE_ENV === 'production') ||
        (req.get('host') && req.get('host').indexOf('lifetau.cc') !== -1)) {
      protocol = 'https';
    }

    var host = req.get('host');
    var pathname = require('url').parse(req.originalUrl).pathname;
    var _url = protocol + '://' + host + pathname;

    // for oauth we need the secret from the database (the lti key is part of the request already)
    var _consumerSecret = ltiSecret;
    // for oauth we need to put the tokenSecret property, even if we don't use it
    var _tokenSecret = '';

    // generate the signature for the request
    var _encodedSignature = oauthSignature.generate(_httpMethod, _url, _parameters, _consumerSecret, _tokenSecret);

    var isMatch = (req.body.oauth_signature === oauthSignature.Rfc3986.prototype.decode(_encodedSignature));

    // Fallback: in case consumer signed using alternate protocol (e.g., http vs https)
    if (!isMatch) {
      var altProtocol = (protocol === 'https') ? 'http' : 'https';
      var _altUrl = altProtocol + '://' + host + pathname;
      var _altEncodedSignature = oauthSignature.generate(_httpMethod, _altUrl, _parameters, _consumerSecret, _tokenSecret);
      isMatch = (req.body.oauth_signature === oauthSignature.Rfc3986.prototype.decode(_altEncodedSignature));
    }

    if (!isMatch) {
      console.log('LTI signature mismatch:', {
        urlTried: _url,
        protocol: protocol,
        host: host,
        pathname: pathname,
        consumerKeyInReq: req.body.oauth_consumer_key,
        signatureInReq: req.body.oauth_signature,
        signatureCalculated: oauthSignature.Rfc3986.prototype.decode(_encodedSignature)
      });
    }

    return isMatch;
  };


  // after retrieving a project form the DB, we need to keep a reference to the project object
  var _prj;
  // after creating a ltiSession in the DB, we need to keep the reference to the ltiSession object
  var _ltiSession;

  // start by looking up the project details, especially regarding the lti settings
  db
    .Project
    .find(_projectId)
    .then(function (prj) {

      // check if lti is enabled for this project and if the caller is authorized by knowing the key and secret
      if (!prj || !prj.isLtiAllowed || !isRequestAuthorized(req, prj.ltiSecret)) {
        // the caller is not an authorized LTI tool consumer
        return Promise.reject({statusCode: 401, msg: 'The project does not allow access via LTI or the provided key/secret combination is wrong.'});
      }
      else {

        // store a reference to the project object
        _prj = prj;

        // the caller is an authorized LTI tool consumer so we create a db entry for the request
        return db
          .LtiSession
          .create({
            userId: req.body.user_id,
            lisResultSourcedid: req.body.lis_result_sourcedid,
            lisOutcomeServiceUrl: req.body.lis_outcome_service_url,
            oauthNonce: req.body.oauth_nonce,
            oauthTimestamp: req.body.oauth_timestamp,
            oauthConsumerKey: req.body.oauth_consumer_key,
            oauthSignatureMethod: req.body.oauth_signature_method,
            oauthVersion: req.body.oauth_version,
            oauthSignature: req.body.oauth_signature
          });
      }
    })
    .then(function (ltiSession) {

      // we need to associate a project with each ltiSession (through a foreign key)
      if(ltiSession !== null) {
        _ltiSession = ltiSession;
        return ltiSession.setProject(_prj);
      }
      else {
        return Promise.reject({statusCode: 500, msg: 'Error while creating an LTI session in the database.'});
      }
    })
    .then(function() {

      // we've store the information about this lti session, now we redirect
      // the redirect triggers a GET request for the project and has the parameters
      // the can be used to identify the lti session when the user submits her solution

      var paramsList = [
        'ltiSessionId=' + encodeURIComponent(_ltiSession.id),
        'ltiUserId=' + encodeURIComponent(req.body.user_id || ''),
        'ltiNonce=' + encodeURIComponent(req.body.oauth_nonce || '')
      ];

      // LTI allows the tool consumer, e.g. edX, to send custom parameters as part of the initial
      // LTI request. Those custom parameters are part of the req.body and are prefixed with "custom_".
      // All LTI custom parameters will start with the keyword "custom_" so we look for those.
      var reservedParams = { ltiSessionId: true, ltiUserId: true, ltiNonce: true };
      for (var propertyInReqBody in req.body) {
        if (propertyInReqBody && propertyInReqBody.substr(0, 7) === 'custom_') {
          var paramKey = propertyInReqBody.substr(7);
          if (!paramKey || reservedParams[paramKey]) {
            continue;
          }
          var paramVal = req.body[propertyInReqBody];
          if (typeof paramVal === 'object') {
            paramVal = JSON.stringify(paramVal);
          }
          paramsList.push(encodeURIComponent(paramKey) + '=' + encodeURIComponent(paramVal));
        }
      }

      var forwardProto = req.headers['x-forwarded-proto'];
      var protocol = (forwardProto ? forwardProto.split(',')[0].trim() : null) || req.protocol;
      if ((process.env.NODE_ENV && process.env.NODE_ENV === 'production') ||
          (req.get('host') && req.get('host').indexOf('lifetau.cc') !== -1)) {
        protocol = 'https';
      }
      var host = req.get('host');
      var _redirectUrl = protocol + '://' + host + '/projects/' + _projectId + '?' + paramsList.join('&');
      res.redirect(_redirectUrl);
    })
    .catch(function(err) {

      console.log('Error in projectjs.initLtiSession:', err);
      if (err && err.stack) {
        console.log(err.stack);
      }

      if(err && err.statusCode === 401) {
        res.status(401).json({msg: 'You are not authorized to access this page. Please check that this project allows for LTI access and that key/secret are correct.'});
      }
      else {
        res.status(500).json({msg: 'Error while creating an LTI session. Please try again. If the error persists, please contact support.'});
      }
    });
};


/**
 * Handles GET requests to /lti/projects/:projectId instead of falling through to Angular's 404 page.
 * Redirects if valid LTI session query params are already present; otherwise returns 405 Method Not Allowed.
 */
var handleLtiGetRequest = function (req, res) {
  var projectId = req.params.projectId;
  if (req.query && req.query.ltiSessionId && req.query.ltiUserId && req.query.ltiNonce) {
    var parsedQuery = require('url').parse(req.originalUrl).query;
    return res.redirect('/projects/' + encodeURIComponent(projectId) + (parsedQuery ? ('?' + parsedQuery) : ''));
  }

  res.setHeader('Allow', 'POST');
  if (req.accepts('html')) {
    return res.status(405).send(
      '<!doctype html><html><head><meta charset="utf-8"><title>LTI Launch Required</title></head>' +
      '<body style="font-family: sans-serif; padding: 32px; color: #333;">' +
      '<h2>LTI Launch Required</h2>' +
      '<p>This exercise must be opened from your course platform (e.g., Campus IL) via LTI POST launch.</p>' +
      '<p>Please return to the course page and reload the unit.</p>' +
      '</body></html>'
    );
  }
  return res.status(405).json({msg: 'This LTI endpoint requires a POST launch from an LTI Tool Consumer.'});
};


/**
 * Handles a new submission.
 * Assumes: a valid projectId in the route at :projectId
 */
var createSubmission = function (req, res) {
  var projectId = req.params.projectId;
  var username = (req.isAuthenticated && req.isAuthenticated() && req.user) ? req.user.username : null;

  db.Project.find({
    where: { id: projectId },
    attributes: ['id', 'language', 'isSubmissionAllowed']
  })
  .then(function (prj) {
    if (!prj) {
      return res.json(404, { msg: 'Project not found.' });
    }

    return projectSrv.isProjectStaff(projectId, username)
      .then(function (isStaff) {
        if (!prj.isSubmissionAllowed && !isStaff) {
          return res.json(403, { msg: 'Submissions are disabled for this project.' });
        }

        // Enforce authoritative project language and userRole from the server (never trust client-supplied role)
        req.body.language = prj.language;
        req.body.userRole = isStaff ? 'owner' : 'user';

        // defines all the 'language' project types that are using dynamic languages
        var _dynamicLanguageProjects = ['Python'];
        // defines all the project types that use some testing framework and a language that needs compilation
        var _testingProjectsCompiledLanguage = ['Haskell-HSpec', 'Java-JUnit'];
        // defines all the project types that use some testing framework and use a dynamic languge
        var _testingProjectsDynamicLanguage = ['Python-UnitTest'];

        if (_dynamicLanguageProjects.indexOf(req.body.language) !== -1) {
          _createSubmissionForDynamicProject(req, res);
        }
        else if (_testingProjectsCompiledLanguage.indexOf(req.body.language) !== -1) {
          _createSubmissionForTestProject(req, res);
        }
        else if (_testingProjectsDynamicLanguage.indexOf(req.body.language) !== -1) {
          // at the moment we call the the same function for compiled and dynamic testing projects
          _createSubmissionForTestProject(req, res);
        }
        else {
          _createSubmissionForCompiledProject(req, res);
        }
      });
  })
  .catch(function (err) {
    console.error('Error in createSubmission:', err);
    res.json(500, { msg: 'Error while processing submission.' });
  });
};


var _createSubmissionForCompiledProject = function (req, res) {
  var projectId = req.params.projectId;

  // Note: the body contains the files in two formats:
  // 1) the property "files" has the files in a format that's compatible with Mantra
  // 2) the property "filesInDefaultFormat" has the files in a format as they are stored in the DB
  var data = req.body;


  // we store the hidden files as part of a submission
  // this guarantees that a teacher can check a submission exactly as it was when a student submitted
  var _hiddenFileSet = [];

  // get additional files that are need to run the project (e.g. hidden files)
  projectSrv
    .getAllHiddenFilesOfProject(projectId, true)//TODO: changed this from false to true because the _submissionRecord needs to include the hidden folders. Mantra however, won't need them. Should refactor.
    .then(function (hiddenFileSet) {

      // store the hidden files; we need to save them to the submission table later on
      _hiddenFileSet = hiddenFileSet;

      // combine the files from the user with any hidden files
      data.files = projectSrv.getCombinedFiles(hiddenFileSet, data.files);

      // the new Mantra needs to know that we don't want a WS stream
      data.stream = false;

      // run a compilation on the project
      return mantraSrv.compile(data);
    })
    .then(function (compilationResult) {

      // if the compilation has errors, reject promise and send error message
      if(compilationResult.compilationError) {
        return Promise.reject({msg: 'Submission failed. Your program does not compile.\nFix all compilation errors and submit again.'});
      }


      // the payload we send to the server
      var payload = {};

      // construct the payload
      payload.language = data.language;
      payload.id = compilationResult.id;
      payload.action = 'run';

      // the new Mantra needs to know that we don't want a WS stream
      payload.stream = false;

      // run the user's program
      return mantraSrv.executeCommand(payload);
    })
    .then(function (executionResult) {

      // the record that we'll store in the database, initialized with reasonable default values
      var _submissionRecord = {
        projectId: projectId,
        hasResult: false,
        testResult: -1,
        numTestsPassed: -1,
        numTestsFailed: -1,
        userId: -1,
        ltiSessionId: -1,
        userFilesDump: JSON.stringify(data.filesInDefaultFormat),
        hiddenFilesDump: (data.userRole === 'owner' || data.userRole === 'ta') ? JSON.stringify([]) : JSON.stringify(_hiddenFileSet)
      };

      // log the submission
      logSrv.addPageLog(logSrv.events.submitEvent(req));


      // set the user id in case the user is actually logged in
      _submissionRecord.userId = req.user ? req.user.id : _submissionRecord.userId;

      // if the submission is has LTI data then store the ltiSubmissionId
      _submissionRecord.ltiSessionId = req.body.hasLtiData ? req.body.ltiData.ltiSessionId : _submissionRecord.ltiSessionId;


      // try to extract the results of running the tests and calculating a grade
      var _results = projectSrv.extractTestResult(executionResult.output);

      // unless the _result array is empty, there are some result we should store
      if (_results.length > 0) {
        // we have test results so we want to store them...

        _submissionRecord.hasResult = true;
        _submissionRecord.testResult = _results[0] || _submissionRecord.testResult; // NOTE: this only reason this works here is because _results contains string values, i.e. "0" rather than integer 0
        _submissionRecord.numTestsPassed = _results[1] || _submissionRecord.numTestsPassed;
        _submissionRecord.numTestsFailed = _results[2] || _submissionRecord.numTestsFailed;
      }

      // store the test result in the database
      return db.Submission.create(_submissionRecord);
    })
    .then(function (submissionRecord) {
      // the db entry for the submission has been created, thus we send a success message

      // if we have a grade & the submission has Lti data, we need to forward the grade to the LTI consumer
      if (submissionRecord.hasResult && submissionRecord.ltiSessionId !== -1) {

        // we can get the ltiSubmissionId
        var _ltiId = submissionRecord.ltiSessionId;
        var _ltiUserId = req.body.ltiData.ltiUserId ? req.body.ltiData.ltiUserId : -1;
        var _ltiNonce = req.body.ltiData.ltiNonce ? req.body.ltiData.ltiNonce : -1;

        ltiSrv.submitGradeToLtiToolConsumer(projectId, _ltiId, _ltiUserId, _ltiNonce, submissionRecord.testResult)
          .then(function (result) {

            if (result.success) {
              res.json(200, {msg: result.msg});
            }
            else {
              res.json(500, {msg: result.msg});
            }
          });
      }
      else {
        res.json(200, {msg: 'Your solution was successfully submitted.'});
      }
    })
    .catch(function(err) {
      // one of the earlier calls throw an error (e.g. compilation errors) so we return an error

      if(err && err.statusCode && err.msg) {
        // all Mantra API calls would provide a statusCode and msg in case an error happend
        res.json(err.statusCode, {msg: err.msg});
      }
      else {
        // something else must have thrown the error
        // try to return the best error message possible

        var errMsg = '';
        if (err.hasOwnProperty('msg')) {
          errMsg = err.msg;
        }
        else {
          errMsg = err.toString();
        }

        res.json(500, {msg: errMsg});
      }
    });
};


var _createSubmissionForTestProject = function (req, res) {
  var projectId = req.params.projectId;

  // Note: the body contains the files in two formats:
  // 1) the property "files" has the files in a format that's compatible with Mantra
  // 2) the property "filesInDefaultFormat" has the files in a format as they are stored in the DB
  var data = req.body;


  // we store the hidden files as part of a submission
  // this guarantees that a teacher can check a submission exactly as it was when a student submitted
  var _hiddenFileSet = [];

  // get additional files that are need to run the project (e.g. hidden files)
  projectSrv
    .getAllHiddenFilesOfProject(projectId, true)//TODO: changed this from false to true because the _submissionRecord needs to include the hidden folders. Mantra however, won't need them. Should refactor.
    .then(function (hiddenFileSet) {

      // store the hidden files; we need to save them to the submission table later on
      _hiddenFileSet = hiddenFileSet;

      // combine the files from the user with any hidden files
      // TODO: quick hack to fix the problem of duplicated hidden files if submission is in role of owner
      // TODO: in detail: for testing this becomes a problem because Kali then runs each hidden test file twice,
      // TODO: thereby increasing the total number of test cases run
      // TODO: this bug affects not only testing but also other compilation and running
      // TODO: it newer shows because the duplicated files get overwritten in Mantra
      if(data.userRole !== 'owner' && data.userRole !== 'ta') {
        data.files = projectSrv.getCombinedFiles(hiddenFileSet, data.files);
      }

      // run a compilation on the project
      return testingSrv.test(data, true);
    })
    .then(function (testingResult) {

      // if the compilation has errors, reject promise and send error message
      // TODO: dynamic runtime projects don't have this
      if(testingResult.compilationError) {
        return Promise.reject('Submission failed. Your program does not compile.\nFix all compilation errors and submit again.');
      }


      // the record that we'll store in the database, initialized with reasonable default values
      var _submissionRecord = {
        projectId: projectId,
        hasResult: false,
        testResult: -1,
        numTestsPassed: -1,
        numTestsFailed: -1,
        userId: -1,
        ltiSessionId: -1,
        userFilesDump: JSON.stringify(data.filesInDefaultFormat),
        hiddenFilesDump: (data.userRole === 'owner' || data.userRole === 'ta') ? JSON.stringify([]) : JSON.stringify(_hiddenFileSet)
      };

      // log the submission
      logSrv.addPageLog(logSrv.events.submitEvent(req));


      // set the user id in case the user is actually logged in
      _submissionRecord.userId = req.user ? req.user.id : _submissionRecord.userId;

      // if the submission is has LTI data then store the ltiSubmissionId
      _submissionRecord.ltiSessionId = req.body.hasLtiData ? req.body.ltiData.ltiSessionId : _submissionRecord.ltiSessionId;


      _submissionRecord.hasResult = true;
      // we want to calculate the percentage of tests passing, but we have to make sure that we don't divide by 0
      if (testingResult.numTestsPassing + testingResult.numTestsFailing > 0) {
        _submissionRecord.testResult = testingResult.numTestsPassing / (testingResult.numTestsPassing + testingResult.numTestsFailing);
      }
      _submissionRecord.numTestsPassed = testingResult.numTestsPassing;
      _submissionRecord.numTestsFailed = testingResult.numTestsFailing;


      // store the test result in the database
      return db.Submission.create(_submissionRecord);
    })
    .then(function (submissionRecord) {
      // the db entry for the submission has been created, thus we send a success message

      // Percentage of test cases successfully passed.
      // Note: in some cases, e.g. when having a Python project that throws an exception, the testResult will be -1; we then say 0% instead of -100%
      var _percentagePassed = Math.round(submissionRecord.testResult === -1 ? 0 : submissionRecord.testResult * 100);

      // if we have a grade & the submission has Lti data, we need to forward the grade to the LTI consumer
      if (submissionRecord.hasResult && submissionRecord.ltiSessionId !== -1) {

        // we can get the ltiSubmissionId
        var _ltiId = submissionRecord.ltiSessionId;
        var _ltiUserId = req.body.ltiData.ltiUserId ? req.body.ltiData.ltiUserId : -1;
        var _ltiNonce = req.body.ltiData.ltiNonce ? req.body.ltiData.ltiNonce : -1;

        ltiSrv.submitGradeToLtiToolConsumer(projectId, _ltiId, _ltiUserId, _ltiNonce, submissionRecord.testResult)
          .then(function (result) {

            if (result.success) {
              // override the default message that comes from the ltiSrv. We add the info about percentage of test cases passed
              result.msg = 'Your solution was successfully submitted.\nYou passed ' + _percentagePassed + '% of all tests.';
              res.json(200, {msg: result.msg});
            }
            else {
              res.json(500, {msg: result.msg});
            }
          });
      }
      else {
        // override the default message that comes from the ltiSrv. We add the info about percentage of test cases passed
        res.json(200, {msg: 'Your solution was successfully submitted.\nYou passed ' + _percentagePassed + '% of all tests.'});
      }
    })
    .catch(function(err) {
      // one of the earlier calls throw an error (e.g. compilation errors) so we return an error
      res.json(500, {msg: err});
    });
};


var _createSubmissionForDynamicProject = function (req, res) {
  var projectId = req.params.projectId;

  // Note: the body contains the files in two formats:
  // 1) the property "files" has the files in a format that's compatible with Mantra
  // 2) the property "filesInDefaultFormat" has the files in a format as they are stored in the DB
  var data = req.body;

  // we store the hidden files as part of a submission
  // this guarantees that a teacher can check a submission exactly as it was when a student submitted
  var _hiddenFileSet = [];

  // get additional files that are need to run the project (e.g. hidden files)
  projectSrv
    .getAllHiddenFilesOfProject(projectId, true)//TODO: changed this from false to true because the _submissionRecord needs to include the hidden folders. Mantra however, won't need them. Should refactor.
    .then(function (hiddenFileSet) {

      // store the hidden files; we need to save them to the submission table later on
      _hiddenFileSet = hiddenFileSet;

      // combine the files from the user with any hidden files
      data.files = projectSrv.getCombinedFiles(hiddenFileSet, data.files);

      // the new Mantra needs to know that we don't want a WS stream
      data.stream = false;

      // run a compilation on the project
      return mantraSrv.compile(data);
    })
    .then(function (executionResult) {

      // the record that we'll store in the database, initialized with reasonable default values
      var _submissionRecord = {
        projectId: projectId,
        hasResult: false,
        testResult: -1,
        numTestsPassed: -1,
        numTestsFailed: -1,
        userId: -1,
        ltiSessionId: -1,
        userFilesDump: JSON.stringify(data.filesInDefaultFormat),
        hiddenFilesDump: (data.userRole === 'owner' || data.userRole === 'ta') ? JSON.stringify([]) : JSON.stringify(_hiddenFileSet)
      };

      // log the submission
      logSrv.addPageLog(logSrv.events.submitEvent(req));


      // set the user id in case the user is actually logged in
      _submissionRecord.userId = req.user ? req.user.id : _submissionRecord.userId;

      // if the submission is has LTI data then store the ltiSubmissionId
      _submissionRecord.ltiSessionId = req.body.hasLtiData ? req.body.ltiData.ltiSessionId : _submissionRecord.ltiSessionId;


      // try to extract the results of running the tests and calculating a grade
      var _results = projectSrv.extractTestResult(executionResult.output);

      // unless the _result array is empty, there are some result we should store
      if (_results.length > 0) {
        // we have test results so we want to store them...

        _submissionRecord.hasResult = true;
        _submissionRecord.testResult = _results[0] || _submissionRecord.testResult; // NOTE: this only reason this works here is because _results contains string values, i.e. "0" rather than integer 0
        _submissionRecord.numTestsPassed = _results[1] || _submissionRecord.numTestsPassed;
        _submissionRecord.numTestsFailed = _results[2] || _submissionRecord.numTestsFailed;
      }

      // store the test result in the database
      return db.Submission.create(_submissionRecord);
    })
    .then(function (submissionRecord) {
      // the db entry for the submission has been created, thus we send a success message

      // if we have a grade & the submission has Lti data, we need to forward the grade to the LTI consumer
      if (submissionRecord.hasResult && submissionRecord.ltiSessionId !== -1) {

        // we can get the ltiSubmissionId
        var _ltiId = submissionRecord.ltiSessionId;
        var _ltiUserId = req.body.ltiData.ltiUserId ? req.body.ltiData.ltiUserId : -1;
        var _ltiNonce = req.body.ltiData.ltiNonce ? req.body.ltiData.ltiNonce : -1;

        ltiSrv.submitGradeToLtiToolConsumer(projectId, _ltiId, _ltiUserId, _ltiNonce, submissionRecord.testResult)
          .then(function (result) {

            if (result.success) {
              res.json(200, {msg: result.msg});
            }
            else {
              res.json(500, {msg: result.msg});
            }
          });
      }
      else {
        res.json(200, {msg: 'Your solution was successfully submitted.'});
      }
    })
    .catch(function(err) {
      // one of the earlier calls throw an error (e.g. compilation errors) so we return an error

      if(err && err.statusCode && err.msg) {
        // all Mantra API calls would provide a statusCode and msg in case an error happend
        res.json(err.statusCode, {msg: err.msg});
      }
      else {
        // something else must have thrown the error
        res.json(500, {msg: JSON.stringify(err)});
      }
    });
};


/**
 * Returns all submissions for a given projectId.
 * Assumes: a valid :projectId
 * Assumes: it's established that the request was made a legit owner of the project
 */
var getAllSubmissions = function(req, res) {

  // get the projectId from the Url path
  var projectId = req.params.projectId;
  // there could be a query ?view=compact
  var _viewQuery = typeof req.query.view !== 'undefined' ? req.query.view : null;
  // there could be a query ?userId=someUserId
  var _userIdQuery = typeof req.query.userId !== 'undefined' ? req.query.userId : null;

  submissionSrv.getAllSubmissionsForProject(projectId, _viewQuery, _userIdQuery)
    .then(function(data) {
      res.json(200, data);
    })
    .catch(function(err) {
      res.json(500, {msg: 'Error while fetching submission data.'});
    });
};


/**
 * Exports all submissions for a given projectId as a CSV file.
 * Assumes: a valid :projectId and owner/TA authorization.
 */
var exportSubmissionsCsv = function(req, res) {
  var projectId = req.params.projectId;
  var proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  var host = req.get('host');
  var baseUrl = host ? (proto + '://' + host) : 'https://codeboard.lifetau.cc';

  submissionSrv.exportSubmissionsCsvForProject(projectId, baseUrl)
    .then(function(csv) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="project_' + projectId + '_submissions.csv"');
      res.send(200, csv);
    })
    .catch(function(err) {
      console.error('[projectCtrl.exportSubmissionsCsv] Error:', err);
      res.json(500, {msg: 'Error while exporting submission data.'});
    });
};


var getSubmission = function (req, res) {

  var submissionId = req.params.submissionId;

  submissionSrv.getSubmissionById(submissionId)
    .then(function(submission) {

      // we could add this information here or on the client; what's better?
      submission.userRole = 'submission';

      res.json(200, submission);
    })
    .catch(function(err) {
      res.json(500, {msg: 'Error retrieving the submission with id ' + submissionId});
    });
};



var getAllUserProjectsForProject = function(req, res) {

  var _projectId = req.params.projectId;

  db.UserProject
    .findAll({
      attributes: ['id', 'updatedAt', 'isLastStoredByOwner'],
      where: {projectId: _projectId},
      order: ['username'],
      include: [
        {
          model: db.User,
          as: 'user',
          attributes: ['username']
        }
      ]
    })
    .then(function(result) {

      // we construct the payload because be we don't want the username as a nested property
      var payload = [];

      for(var i = 0; i < result.length; i++) {
        payload.push({
          userprojectId: result[i].id,
          username: result[i].user.username,
          updatedAt: result[i].updatedAt,
          isLastStoredByOwner: result[i].isLastStoredByOwner
        });
      }

      res.json(200, payload);
    });
};


/**
 * Gets the a userproject (a version of a project that was saved by user) and combines it with hidden files
 * and other project information such that is a full project that can be inspected by an owner.
 *
 * Assumes: the combination of :projectId and :userprojectId is valid (the two must be from the same row in in the db)
 * (check implemented in mw.isValidProjectIdAndUserprojectIdCombo)
 *
 * @param req
 * @param res
 */
var getUserProjectForProject = function(req, res) {

  // extract the projectId from the route
  var _projectId = req.params.projectId;

  // extract the userprojectId from the route
  var _userprojectId = req.params.userprojectId;

  // variable to store the userProject retrieved from the DB
  var _userProject;

  db.UserProject
    .find({
      where: {id: _userprojectId},
      attributes: ['id', 'lastUId', 'files', 'updatedAt'],
      include: [
        {
          model: db.Project,
          as: 'project',
          attributes: ['id', 'projectname', 'language', 'description', 'isSubmissionAllowed']
        },
        {
          model: db.User,
          as: 'user',
          attributes: ['id', 'username']
        }
      ]
    })
    .then(function(aUserProject) {
      // save the userProject
      _userProject = aUserProject;

      // the userProject will not contain any hidden files; we need to fetch them separately
      return db.Project
        .find({
          where: {id: _projectId},
          include: [
            {
              model: db.File,
              as: 'fileSet',
              where: {isHidden: true},  // Note: here we only get hidden files because we combine those with the non-hidden files that the user stored.
              attributes: ['id', 'filename', 'path', 'uniqueId', 'parentUId', 'isFolder', 'content', 'isHidden']
            }
          ]
        });
    })
    .then(function(aProjectHiddenFiles) {

      // check if there are any hidden files: if yes, make the part of the project property
      if (aProjectHiddenFiles) {
        _userProject.project.fileSet = aProjectHiddenFiles.fileSet;
      }
      else {
        // attach an empty array so we can concatenate arrays later on
        _userProject.project.fileSet = [];
      }

      return _userProject;
    })
    .then(function(aFullUserProject){
      if(!(aFullUserProject)) {
        // result shouldn't be null or any false value but we check to catch unexpected problems
        return Promise.reject({statusCode: 500, msg: 'Error retrieving userProject with id ' + _userprojectId + ' for project with id ' + _projectId});
      }
      else {
        // we have a userProject; now construct the payload in a format that's expected by the client
        var _payload = {
          userprojectId: aFullUserProject.id,
          projectId: aFullUserProject.project.id,
          projectname: aFullUserProject.project.projectname,
          language: aFullUserProject.project.language,
          description: aFullUserProject.project.description,
          lastUId: aFullUserProject.lastUId,
          isSubmissionAllowed: false,
          fileSet: JSON.parse(aFullUserProject.files).concat(aFullUserProject.project.fileSet),
          userRole: 'userproject',
          username: aFullUserProject.user.username
        };

        // the uniqueIds of user files and hidden files might overlap; we recalculate them
        var fixedIds = projectSrv.recalculateUniqueIds(_payload.fileSet);

        // update the payload with the recalculated file ids
        _payload.fileSet = fixedIds.fileSet;
        _payload.lastUId = fixedIds.lastUId;

        res.json(200, _payload);
      }
    })
    .catch(function(err) {
      res.json(err.statusCode, {msg: err.msg});
    });
};


module.exports = {
  isAuthorizedOwner: isAuthorizedOwner,
  getAllProjects: getAllProjects,
  getAllFeaturedProjects: getAllFeaturedProjects,
  getProjectSettings: getProjectSettings,
  getProjectSummary: getProjectSummary,
  getFullProject: getFullProject,
  getLimitedProject: getLimitedProject,
  getUserProject: getUserProject,
  putProjectSettings: putProjectSettings,
  deleteProject: deleteProject,
  createProjectForUser: createProjectForUser,
  cloneProject: cloneProject,
  putProject: putProject,
  putProjectForUser: putProjectForUser,
  getUserProjects: getUserProjects,
  runLimitedActionOnProject: runLimitedActionOnProgram,
  runActionOnProject: runActionOnProject,
  _applyLectureDebugTimeout: _applyLectureDebugTimeout,
  _injectDebugWatch: _injectDebugWatch,
  startContainer: startContainer,
  stopContainer: stopContainer,
  initLtiSession: initLtiSession,
  handleLtiGetRequest: handleLtiGetRequest,
  createSubmission: createSubmission,
  getAllSubmissions: getAllSubmissions,
  exportSubmissionsCsv: exportSubmissionsCsv,
  getSubmission: getSubmission,
  getAllUserProjectsForProject: getAllUserProjectsForProject,
  getUserProjectForProject: getUserProjectForProject
};

