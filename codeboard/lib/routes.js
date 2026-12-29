'use strict';

var index = require('./controllers/index.js'),
  authCtrl = require('./controllers/authenticationCtrl.js'),
  projectCtrl = require('./controllers/projectCtrl.js'),
  userCtrl = require('./controllers/userCtrl.js'),
  uploadCtrl = require('./controllers/uploadCtrl.js'),
  importCtrl = require('./controllers/importCtrl.js'),
  mw = require('./middleware.js'),
  logCtrl = require('./controllers/logCtrl.js'),
  roleCtrl = require('./controllers/roleCtrl.js'),
  supportCtrl = require('./controllers/supportCtrl.js'),
  aiCtrl = require('./controllers/aiCtrl.js');


var db = require('./models/index.js');
var util = require('./util.js');

/**
 * Application routes
 */
module.exports = function(app) {

  /** Routes related to a session **/

  app.get('/api/session', authCtrl.isAuthenticated);
  app.post('/api/session', authCtrl.login);
  app.delete('/api/session', authCtrl.logout);


  /** Route to reset the password */

  app.put('/api/passwordReset', authCtrl.resetPassword);
  app.post('/api/passwordReset', authCtrl.resetPassword);
  app.get('/api/passwordReset/:token', authCtrl.verifyResetToken);
  app.post('/api/passwordReset/:token', authCtrl.setNewPasswordWithToken);
  app.put('/api/passwordReset/:token', authCtrl.setNewPasswordWithToken);


  /** Routes related to users **/

  app.get('/api/users', function(req, res) { res.send(401); }); // block public listing of all users
  app.post('/api/users', userCtrl.createUser); // create a new user

  app.get('/api/users/:username', mw.isAuth, mw.isSelf, userCtrl.getUser);

  app.post('/api/users/:username/settings/userImage', mw.isAuth, mw.isSelf, uploadCtrl.userImage); // update the user profile picture
  app.post('/api/users/:username/import/zip', mw.isAuth, mw.isSelf, importCtrl.importZipForUser); // import projects from zip
  app.get('/api/users/:username/settings', mw.isAuth, mw.isSelf, userCtrl.getUserSettings); // get the user data for displaying in the settings form; this contains data that otherwise should be secret, e.g. the non-public email of the user
  app.put('/api/users/:username/settings', mw.isAuth, mw.isSelf, userCtrl.putUserSettings); // update the user data
  app.put('/api/users/:username/settings/password', mw.isAuth, mw.isSelf, userCtrl.putPassword); // update the user's password

  // routes for projects that are linked to a user (strictly restricted to the authenticated user themselves)
  app.get('/api/users/:username/projects', mw.isAuth, mw.isSelf, projectCtrl.getUserProjects); // get all projects of the current user

  // get the version of a project for displaying in the IDE as it has been stored by a user (UserProject)
  app.get('/api/users/:username/projects/:projectId', mw.isAuth, mw.isSelf, mw.isValidProjectId, mw.isUserElseNextRoute, projectCtrl.getUserProject); // user must have access rights to retrieve her version of the project
  app.get('/api/users/:username/projects/:projectId', mw.isAuth, mw.isSelf, mw.isLtiUserElseNextRoute, projectCtrl.getUserProject); // (assume: isAuth, isValidProjectId) project may be private but current user is an LTI user
  app.get('/api/users/:username/projects/:projectId', mw.isAuth, mw.isSelf, mw.isPublicProject, projectCtrl.getUserProject); // (assume: isAuth, validProjectId) project is public so every user can retrieve her version of the project


  /** Routes related to multiple projects **/

  app.get('/api/projects', projectCtrl.getAllProjects); // get all public projects
  app.get('/api/projects/featured', projectCtrl.getAllFeaturedProjects); // get all featured projects
  app.post('/api/projects', mw.isAuth, projectCtrl.createProjectForUser); // create a new project


  /** Routes related to a project **/

  // route that's only used to check if the current user is an owner or TA of the project
  // (used in Angular's router at "resolve" time to prevent rendering of pages a user is not authorized to see)
  app.get('/api/projects/:projectId/authorizedownercheck', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, projectCtrl.isAuthorizedOwner);

  // routes for the settings of a project
  app.get('/api/projects/:projectId/settings', mw.isValidProjectId, mw.isAuth, mw.isOwner, projectCtrl.getProjectSettings);
  app.put('/api/projects/:projectId/settings', mw.isValidProjectId, mw.isAuth, mw.isOwner, projectCtrl.putProjectSettings);

  // Note: the following routes use "next('route')" in the middleware; Note: the follow-up routes don't do redundant checks for isValidProject
  // if the project id is valid, the user is authenticated and the owner or TA, load the full project
  app.get('/api/projects/:projectId', mw.isValidProjectId, mw.isAuthElseNextRoute, mw.isOwnerOrTaElseNextRoute, projectCtrl.getFullProject);
  // (if the project id is valid) the user is authenticated and a user of the project, load the limited view of the project
  app.get('/api/projects/:projectId', mw.isAuthElseNextRoute, mw.isUserElseNextRoute, projectCtrl.getLimitedProject);

  app.get('/api/projects/:projectId', mw.isLtiUserElseNextRoute, projectCtrl.getLimitedProject);
  // (if the project id is valid) and the project is public, load the limited view of the project
  app.get('/api/projects/:projectId', mw.isPublicProject, projectCtrl.getLimitedProject);

  // update a project (for project owners/TAs) or save a version (for project users)
  app.put('/api/projects/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTaElseNextRoute, projectCtrl.putProject); // current user is owner/TA, so we modify the actual project
  app.put('/api/projects/:projectId', mw.isValidProjectId, mw.isAuth, mw.isUserElseNextRoute, projectCtrl.putProjectForUser); // current user has access rights to project, so we save a version for the user
  app.put('/api/projects/:projectId', mw.isValidProjectId, mw.isAuth, mw.isLtiUserElseNextRoute, projectCtrl.putProjectForUser); // current user has no access rights but connects via LTI which overrides the access rights
  app.put('/api/projects/:projectId', mw.isValidProjectId, mw.isAuth, mw.isPublicProject, projectCtrl.putProjectForUser); // project is public, so we can save a version for every authenticated user

  // delete a project
  app.delete('/api/projects/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwner, projectCtrl.deleteProject);

  // clone a project (strictly for project owners and TAs)
  app.post('/api/projects/:projectId/clone', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, projectCtrl.cloneProject);

  // upload CSV/TXT data files to a project (strictly for project owners and TAs)
  app.get('/api/projects/:projectId/files/upload/config', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, uploadCtrl.getProjectUploadConfig);
  app.post('/api/projects/:projectId/files/upload', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, uploadCtrl.uploadProjectDataFile);

  // run operations on a project (e.g. compile, run, test); Note: the follow-up routes don't do redundant checks for isValidProject
  app.post('/api/projects/:projectId', mw.isValidProjectId, mw.isAuthElseNextRoute, mw.isOwnerOrTaElseNextRoute, projectCtrl.runActionOnProject);
  app.post('/api/projects/:projectId', mw.isAuthElseNextRoute, mw.isUserElseNextRoute, projectCtrl.runLimitedActionOnProject);
  app.post('/api/projects/:projectId', mw.isLtiUserElseNextRoute, projectCtrl.runLimitedActionOnProject);
  app.post('/api/projects/:projectId', mw.isPublicProject, projectCtrl.runLimitedActionOnProject);


  /** Routes for the summary of a project */

  // to a the summary of a project, the project must be public, or the current user must be owner, TA, or user of the project (then it can be private)
  app.get('/api/projects/:projectId/summary', mw.isValidProjectId, mw.isAuthElseNextRoute, mw.isOwnerOrTaElseNextRoute, projectCtrl.getProjectSummary);
  app.get('/api/projects/:projectId/summary', mw.isAuthElseNextRoute, mw.isOwnerOrUserElseNextRoute, projectCtrl.getProjectSummary);
  app.get('/api/projects/:projectId/summary', mw.isPublicProject, projectCtrl.getProjectSummary);


  /** Routes  used when an LTI Tool Consumer wants a access a project */

  // route where the Tool Consumer posts the basic LTI data (and handle accidental GET cleanly)
  app.get('/lti/projects/:projectId', mw.isValidProjectId, projectCtrl.handleLtiGetRequest);
  app.post('/lti/projects/:projectId', mw.isValidProjectId, projectCtrl.initLtiSession);


  /** Route to handle submissions */

  app.get('/api/projects/:projectId/submissions', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, projectCtrl.getAllSubmissions);
  app.get('/api/projects/:projectId/submissions/export', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, projectCtrl.exportSubmissionsCsv);
  // handle a new submission of a student solution (requires project access rights)
  app.post('/api/projects/:projectId/submissions', mw.isValidProjectId, mw.isAuthElseNextRoute, mw.isOwnerOrTaElseNextRoute, projectCtrl.createSubmission);
  app.post('/api/projects/:projectId/submissions', mw.isAuthElseNextRoute, mw.isUserElseNextRoute, projectCtrl.createSubmission);
  app.post('/api/projects/:projectId/submissions', mw.isLtiUserElseNextRoute, projectCtrl.createSubmission);
  app.post('/api/projects/:projectId/submissions', mw.isPublicProject, projectCtrl.createSubmission);
  /** route for a particular submission */
  app.get('/api/projects/:projectId/submissions/:submissionId', mw.isValidProjectIdAndSubmissionIdCombo, mw.isAuth, mw.isOwnerOrTa, projectCtrl.getSubmission);


  /** Routes for versions of a project stored by users */

  app.get('/api/projects/:projectId/userprojects', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, projectCtrl.getAllUserProjectsForProject);
  app.get('/api/projects/:projectId/userprojects/:userprojectId', mw.isValidProjectIdAndUserprojectIdCombo, mw.isAuth, mw.isOwnerOrTa, projectCtrl.getUserProjectForProject);

  /** Routes related to Role Management & TA Assignment **/
  app.get('/api/roles/users', mw.isAuth, roleCtrl.searchUsers);
  app.get('/api/roles/projects', mw.isAuth, roleCtrl.getProjectsForRoleManagement);
  app.post('/api/roles/assign', mw.isAuth, roleCtrl.assignRole);
  app.post('/api/roles/instructorta', mw.isAuth, roleCtrl.toggleInstructorTa);


  /** Routes used for logging functionality */

  app.get('/api/log/user/summaryProjectAccess/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, logCtrl.getProjectAccessPerProjectLogs);
  app.get('/api/log/user/summaryCompiler/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, logCtrl.getCompilerActivityPerProjectLogs);
  app.get('/api/log/user/summarySubmitAccess/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, logCtrl.getSubmitPerProjectLogs);
  app.get('/api/log/user/summaryProjectCompilationRunDay/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, logCtrl.getCompilationPerDayLogs); // get the summary of compilation and run per day for a project id
  app.get('/api/log/user/summaryProjectAccessDay/:projectId', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, logCtrl.getProjectAccessPerDayLogs); // get the summary of user access per day for a project id


  /** Routes for AI Pedagogical Tutor **/

  app.post('/api/projects/:projectId/ai/hint-ladder', mw.isValidProjectId, mw.canAccessProject, aiCtrl.hintLadder);
  app.post('/api/projects/:projectId/ai/predict-output', mw.isValidProjectId, mw.canAccessProject, aiCtrl.predictOutput);
  app.post('/api/projects/:projectId/ai/quiz', mw.isValidProjectId, mw.canAccessProject, aiCtrl.quiz);
  app.post('/api/projects/:projectId/ai/quiz/evaluate', mw.isValidProjectId, mw.canAccessProject, aiCtrl.evaluateQuiz);
  app.post('/api/projects/:projectId/ai/run-and-explain', mw.isValidProjectId, mw.canAccessProject, aiCtrl.runAndExplain);
  app.post('/api/projects/:projectId/ai/chat', mw.isValidProjectId, mw.canAccessProject, aiCtrl.chat);

  /** AI Tutor Analytics & Reporting (STRICTLY for Owners and TAs only) **/
  app.get('/api/projects/:projectId/ai/analytics', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, aiCtrl.getProjectAiAnalytics);
  app.get('/api/projects/:projectId/ai/logs', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, aiCtrl.getProjectAiLogs);
  app.get('/api/projects/:projectId/ai/analytics/export', mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa, aiCtrl.exportProjectAiAnalyticsCsv);


  /** Routes for the support and debugging functionality (disabled for security) */

  app.post('/support/lti/debug', function(req, res) { res.send(403); });
  app.put('/support/lti/debug/outcome', function(req, res) { res.send(403); });


  /** Routes to start and stop container */

  app.get('/api/startContainer/:mantraId/:containerId/start', projectCtrl.startContainer);
  app.get('/api/stopContainer/:mantraId/:containerId/stop', projectCtrl.stopContainer);


  // All undefined api routes should return a 404
  app.get('/api/*', function(req, res) {
    res.send(404);
  });


  // All other routes to use Angular routing in app/scripts/app.js
  app.get('/partials/*', index.partials);

  app.get('/*', index.index);
};
