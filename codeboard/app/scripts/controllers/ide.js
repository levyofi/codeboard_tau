'use strict';

var app = angular.module('codeboardApp');


app.controller('IdeCtrl',
  ['$scope', '$rootScope', '$log', '$sce', '$location', '$routeParams', '$window', '$http', '$timeout', '$uibModal', 'ProjectFactory', 'projectData', 'ltiData', 'IdeMsgService', 'IdeSnippetsSrv','UserSrv', 'WebsocketSrv',
    function ($scope, $rootScope, $log, $sce, $location, $routeParams, $window, $http, $timeout, $uibModal, ProjectFactory, projectData, ltiData, IdeMsgService, IdeSnippetsSrv, UserSrv, WebsocketSrv) {


      // First we handle all data that was injected as part of the app.js resolve.
      // set the ProjectFactory to contain the project loaded from the server
      ProjectFactory.setProjectFromJSONdata(projectData, ltiData);
      $scope.projectId = $routeParams.projectId;

      /**
       * Function to load the saved version of a project for a user.
       * Note: this function needs to execute when the controller is loaded. We invoke the function at the end
       * of the controller. Don't invoke it any earlier as we first need to parse all the functions declared
       * in the controller.
       */
      var loadUserProject = function() {

        // if the current user in the role of 'user' (and not 'owner'),
        // we check if there's a saved version that we could load
        // also, we only need to check if the current user is actually authenticated (rather than being #anonymous)
        if (ProjectFactory.getProject().userRole == 'user' &&  UserSrv.isAuthenticated()) {

          // the url from which to get the files of the user's project
          var _urlForUserProject = '/api/users/' + UserSrv.getUsername() + '/projects/' + $routeParams.projectId;

          // if we have a Lti user, we need to attach the Lti parameters because the server checks if the user is an lti user and grants access accordingly
          if($routeParams.ltiSessionId && $routeParams.ltiUserId && $routeParams.ltiNonce) {
            _urlForUserProject += '?ltiSessionId=' + $routeParams.ltiSessionId + '&ltiUserId=' + $routeParams.ltiUserId + '&ltiNonce=' + $routeParams.ltiNonce;
          }

          // check if the user has a saved version of a project
          $http
            .get(_urlForUserProject)
            .success(function(result) {

              /** The controller for the modal */
              var loadUserProjectModalInstanceCtrl =  ['$scope', '$uibModalInstance', 'UserSrv', function ($scope, $uibModalInstance, UserSrv) {

                $scope.ok = function () {
                  $uibModalInstance.close();
                };

                $scope.cancel = function () {
                  $uibModalInstance.dismiss();
                };

                $scope.getUsername = function() {
                  return UserSrv.getUsername();
                }
              }];


              /** Function to open the modal where the user must confirm the loading of the project */
              var openModal = function(closeAction, dismissAction) {

                var modalInstance = $uibModal.open({
                  templateUrl: 'ideLoadUserProjectModal.html',
                  controller: loadUserProjectModalInstanceCtrl
                });

                modalInstance.result.then(
                  function () {
                    // the user clicked ok (i.e. the promise resolves successfully)
                    $log.debug('User confirmed to load saved project.');

                    // run the closeAction function if it's defined
                    if (closeAction) {
                      closeAction();
                    }

                    // we need to request that the URI is check for any "?view=..." query string
                    // in order to display some files in the ace editor
                    $rootScope.$broadcast(IdeMsgService.msgProcessViewQueryStringRequest().msg);
                  },
                  function () {
                    // the user canceled (i.e. the promise is rejected)
                    $log.debug('User canceled loading of the saved project.');

                    // run the dissmissAction if it's defined
                    if (dismissAction) {
                      dismissAction();
                    }

                    // we need to request that the URI is check for any "?view=..." query string
                    // in order to display some files in the ace editor
                    $rootScope.$broadcast(IdeMsgService.msgProcessViewQueryStringRequest().msg);
                  });
              };


              // the http call to check if the user has a saved version was successful, thus
              // we call the openModal() function; as a first arguement we provide a function
              // that will load the user's version into the ProjectFactory
              openModal(function() {

                // this inner function will be called if the user agrees
                // it will overwrite the default version of the project with the user's version
                var userProjectData = {
                  // the name of the project
                  name: ProjectFactory.getProject().name,
                  // the last unique Id that was used to create a file
                  lastUId: result.project.lastUId,
                  // programming language of the project
                  language: ProjectFactory.getProject().language,
                  // the role of the user who is currently looking at the project in the browser
                  userRole: ProjectFactory.getProject().userRole,
                  // the files of the user
                  fileSet: result.files
                };


                // update the project data in the ProjectFactory
                ProjectFactory.setProjectFromJSONdata(userProjectData, ltiData, ProjectFactory.getProject().staticFiles);


                // make sure the Tree reloads and shows the user's version
                $rootScope.$broadcast(IdeMsgService.msgReloadTreeFromProjectFactory().msg);

              });
            })
            .error(function(err) {
              $log.debug(err);

              // we need to request that the URI is check for any "?view=..." query string
              // in order to display some files in the ace editor
              $rootScope.$broadcast(IdeMsgService.msgProcessViewQueryStringRequest().msg);
            });
        }
        else {
          // don't need to show the modal for loading a user project
          // but we need to request that the URI is check for any "?view=..." query string
          // in order to display some files in the ace editor
          $rootScope.$broadcast(IdeMsgService.msgProcessViewQueryStringRequest().msg);
        }
      };



      // this function is called when closing or reloading the browser window
      $window.onbeforeunload = function (event) {
        var message = 'You currently have unsaved changes.';

        // make sure we saved the content currently displayed before deciding if there are unsaved changes
        saveCurrentlyDisplayedContent();

        if (typeof event == 'undefined') {
          event = window.event;
        }
        if (event && ProjectFactory.isProjectModified()) {
          event.returnValue = message;
          return message;
        }
        else {
          // returning a void values prevents the popup to be shown
          return null;
        }
      }


      // this function is called when the user clicks on some UI element (e.g. button) that changes the location
      $scope.$on('$locationChangeStart', function(event) {

        // make sure we saved the content currently displayed before deciding if there are unsaved changes
        saveCurrentlyDisplayedContent();

        // if the user has unsaved changes, show the message
        if(ProjectFactory.isProjectModified()) {

          var message = 'You currently have unsaved changes.\n\nAre you sure you want to leave this page?';

          var answer = confirm(message);
          if (!answer) {
            event.preventDefault();
          }
        }
      });


      // if the project Url has a query string with a "view" parameter, we use that information
      // to open some files in the editor
      // Example: ?view=2.1-1.0 would open the files with nodeId 2 and nodeId 1 and make file 2 the active one
      // The general format is: ?view=nodeId.active-nodeId.active-nodeId.active-...
      var processViewQueryString = function processViewQueryString () {

        // check for the "view" query string
        if($routeParams.view) {

          $log.debug('idejs.processViewQueryString: Found a "view" query string in the URL: ' + $routeParams.view);

          // Array containing objects where each object defines the settings for a particualr file
          var viewSettings = [];

          // split the "view" query string on all "-" characters
          var queryStringElements = ($routeParams.view).split('-');


          for(var i = 0; i < queryStringElements.length; i++) {

            // split the element at the "dot" to get the nodeId and the active setting
            var details = queryStringElements[i].split('.');

            // we expect that a details has 2 numbers (check via isNaN)
            if(!(details.length == 2 && isNaN(details[0]) && isNaN(details[1]))) {

              var nodeId = parseInt(details[0]);
              var nodeActive = parseInt(details[1])

              // check that the nodeId actually exists in the project and that it's not representing a folder
              if (ProjectFactory.hasNode(nodeId) && !(ProjectFactory.getNode(nodeId).isFolder)) {

                var viewSetting = {
                  nodeId: nodeId,
                  nodeActive: nodeActive
                };

                // store the view setting for the current file
                viewSettings.push(viewSetting);
              }
            }
          }

          // open all the files based on their nodeId
          for (var i = 0; i <  viewSettings.length; i++) {
              var req = IdeMsgService.msgDisplayFileRequest(viewSettings[i].nodeId);
              $rootScope.$broadcast(req.msg, req.data);
          }

          // now that all files have been opened in the right order, we figure out which file should be the active one
          for (var i = 0; i <  viewSettings.length; i++) {
            if(viewSettings[i].nodeActive) {
              var req = IdeMsgService.msgDisplayFileRequest(viewSettings[i].nodeId);
              $rootScope.$broadcast(req.msg, req.data);
            }
          }
        }
      };


      /**
       * Function that handles the displaying of a Mantra WebSocket output.
       * @param {string} aStreamUrl - the WS Url to connect to the Mantra container
       * @param {string} aStartUrl - the Url to start the Mantra container
       * @param {boolean} [aRenderAsHtmlOutput=false] - should the output be rendered as HTML
       */
      var displayWSOutputStream = function(aStreamUrl, aStartUrl, aRenderAsHtmlOutput, aHasWatchData, aIsDebugInteractive, aIsDebug) {

        // counter for the number of messages added to the output (1 on every WS send event)
        var numOfMessages = 0;
        // max number of characters we allow in terminal output (increased for rich HTML plots and images)
        var maxNumOfMessageCharacters = 500000;

        // if aRenderAsHtmlOutput is undefined, default to false
        // if the language doesn't require compilation, e.g. Python, enable the html rendering of the output
        var lRenderOutputAsHTML = aRenderAsHtmlOutput || !($scope.isCompilationNeeded());
        var hasWatchData = !!aHasWatchData;
        var isDebug = (typeof aIsDebug !== 'undefined') ? !!aIsDebug : !!aIsDebugInteractive;

        // buffer for accumulating raw stream when debugging to extract watch/debug payload
        var rawStreamBuffer = '';

        // clear the output
        setOutput('', lRenderOutputAsHTML);

        var decodePayload = function(str) {
          str = str.trim();
          if (str.charAt(0) === '{' || str.charAt(0) === '[') {
            return JSON.parse(str);
          }
          try {
            if (window.TextDecoder) {
              var binary = window.atob(str);
              var bytes = new Uint8Array(binary.length);
              for (var i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
              }
              return JSON.parse(new window.TextDecoder('utf-8').decode(bytes));
            } else {
              return JSON.parse(decodeURIComponent(escape(window.atob(str))));
            }
          } catch (e) {
            return JSON.parse(window.atob(str));
          }
        };

        var cleanEchoes = function(text) {
          return text.replace(/(?:^|\r?\n)(?:next|step|continue|return|quit|break \d+|clear \d+)(?:\r?\n|$)/g, '\n').replace(/^\n+/, '');
        };

        var _extractWatchData = function(buffer) {
          try {
            var startTag = '<<<COBO_WATCH_DATA_START>>>';
            var endTag = '<<<COBO_WATCH_DATA_END>>>';
            var startIdx = buffer.indexOf(startTag);
            var endIdx = buffer.indexOf(endTag);
            if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
              var jsonStr = buffer.substring(startIdx + startTag.length, endIdx).trim();
              var parsed = decodePayload(jsonStr);
              $scope.watchVariables = parsed.variables || [];
              $scope.watchStatus = 'done';
              if (parsed && parsed.hadError) {
                $scope.watchExecutionError = parsed.error || { type: 'Error', message: 'Program encountered an error and did not complete' };
              } else {
                $scope.watchExecutionError = null;
              }
              if (isDebug) {
                $scope.expandWatchPanel();
              }
              $scope.$applyAsync();
              return true;
            }
          } catch (e) {
            $log.error('Error parsing watch data:', e);
            $scope.watchStatus = 'error';
          }
          return false;
        };

        var onWSOpenCallback = function () {

          $http.get(aStartUrl)
            .then(function (success) {
              $log.debug('websocketSrvjs.onOpen: container successfully started');

              if(ideState.actionAllowsForStopping) {
                // send out a msg that now a container is running that could be stopped (e.g. by the user)
                $rootScope.$broadcast(IdeMsgService.msgStoppableActionAvailable().msg);
              }
            },
            function (errorResponse) {
              $log.debug('websocketSrvjs.onOpen: problem starting container.');
              $log.debug(errorResponse);
              var statusText = (errorResponse && errorResponse.status) ? ('status ' + errorResponse.status) : 'server unreachable';
              addToOutput('\n-- Error starting container (' + statusText + '). Please try again. --\n', false);
            });
        };


        // Function to handle the event of the WS receiving data
        var onWSDataHandler = function(aNewlyReceivedData) {

          if (aIsDebugInteractive) {
            rawStreamBuffer += aNewlyReceivedData;

            var TAG_START_PREFIX = '<<<COBO_DEBUG_';
            var TAG_CLOSE = '>>>';

            while (rawStreamBuffer.length > 0) {
              var tagStartIdx = rawStreamBuffer.indexOf(TAG_START_PREFIX);

              if (tagStartIdx !== -1) {
                // There is a debug tag starting at tagStartIdx.
                // Flush everything BEFORE tagStartIdx as user console output:
                if (tagStartIdx > 0) {
                  var userOutput = rawStreamBuffer.substring(0, tagStartIdx);
                  userOutput = cleanEchoes(userOutput);
                  if (userOutput.length > 0) {
                    addToOutput(userOutput, lRenderOutputAsHTML);
                    numOfMessages += 1;
                  }
                }

                // Advance rawStreamBuffer to start directly with the tag
                rawStreamBuffer = rawStreamBuffer.substring(tagStartIdx);

                // Check if the closing >>> has arrived
                var tagEndIdx = rawStreamBuffer.indexOf(TAG_CLOSE);
                if (tagEndIdx !== -1) {
                  // The tag is complete!
                  var fullTag = rawStreamBuffer.substring(0, tagEndIdx + TAG_CLOSE.length);
                  var endOffset = tagEndIdx + TAG_CLOSE.length;
                  if (rawStreamBuffer.substr(endOffset, 2) === '\r\n') {
                    endOffset += 2;
                  } else if (rawStreamBuffer.charAt(endOffset) === '\n') {
                    endOffset += 1;
                  }
                  rawStreamBuffer = rawStreamBuffer.substring(endOffset);

                  // Process tag
                  if (fullTag.indexOf('<<<COBO_DEBUG_PAUSED_B64:') === 0) {
                    var b64Data = fullTag.substring('<<<COBO_DEBUG_PAUSED_B64:'.length, fullTag.length - TAG_CLOSE.length);
                    try {
                      var pData = decodePayload(b64Data);
                      $scope.debugInteractiveState.active = true;
                      $scope.debugInteractiveState.paused = true;
                      $scope.debugInteractiveState.line = pData.line;
                      $scope.debugInteractiveState.file = pData.file;
                      $scope.watchVariables = pData.variables || [];
                      $scope.watchStatus = 'paused';
                      $scope.setActiveExecutionLine(pData.line);
                      $scope.expandWatchPanel();
                      $scope.$applyAsync();
                    } catch (err) {
                      $log.error('Error parsing debug paused data (b64):', err);
                    }
                  } else if (fullTag.indexOf('<<<COBO_DEBUG_PAUSED:') === 0) {
                    var jsonStr = fullTag.substring('<<<COBO_DEBUG_PAUSED:'.length, fullTag.length - TAG_CLOSE.length);
                    try {
                      var pData = decodePayload(jsonStr);
                      $scope.debugInteractiveState.active = true;
                      $scope.debugInteractiveState.paused = true;
                      $scope.debugInteractiveState.line = pData.line;
                      $scope.debugInteractiveState.file = pData.file;
                      $scope.watchVariables = pData.variables || [];
                      $scope.watchStatus = 'paused';
                      $scope.setActiveExecutionLine(pData.line);
                      $scope.expandWatchPanel();
                      $scope.$applyAsync();
                    } catch (err) {
                      $log.error('Error parsing debug paused data (plain):', err);
                    }
                  } else if (fullTag.indexOf('<<<COBO_DEBUG_FINISHED_B64:') === 0) {
                    var b64Finish = fullTag.substring('<<<COBO_DEBUG_FINISHED_B64:'.length, fullTag.length - TAG_CLOSE.length);
                    try {
                      var fData = decodePayload(b64Finish);
                      if (fData && fData.variables) {
                        $scope.watchVariables = fData.variables;
                      }
                      if (fData && fData.hadError) {
                        $scope.watchExecutionError = fData.error || { type: 'Error', message: 'Program encountered an error and did not complete' };
                      } else {
                        $scope.watchExecutionError = null;
                      }
                    } catch (fErr) {
                      $log.error('Error parsing debug finished data (b64):', fErr);
                    }
                    $scope.debugInteractiveState.active = false;
                    $scope.debugInteractiveState.paused = false;
                    $scope.watchStatus = 'done';
                    $scope.clearActiveExecutionLine();
                    if (isDebug) {
                      $scope.expandWatchPanel();
                    }
                    $scope.$applyAsync();
                  } else if (fullTag.indexOf('<<<COBO_DEBUG_FINISHED:') === 0) {
                    var finishStr = fullTag.substring('<<<COBO_DEBUG_FINISHED:'.length, fullTag.length - TAG_CLOSE.length);
                    try {
                      var fData2 = decodePayload(finishStr);
                      if (fData2 && fData2.variables) {
                        $scope.watchVariables = fData2.variables;
                      }
                      if (fData2 && fData2.hadError) {
                        $scope.watchExecutionError = fData2.error || { type: 'Error', message: 'Program encountered an error and did not complete' };
                      } else {
                        $scope.watchExecutionError = null;
                      }
                    } catch (fErr2) {}
                    $scope.debugInteractiveState.active = false;
                    $scope.debugInteractiveState.paused = false;
                    $scope.watchStatus = 'done';
                    $scope.clearActiveExecutionLine();
                    if (isDebug) {
                      $scope.expandWatchPanel();
                    }
                    $scope.$applyAsync();
                  } else if (fullTag.indexOf('<<<COBO_DEBUG_INFO:') === 0) {
                    // Internal debug info (e.g. breakpoint acknowledged)
                  }
                  // Continue while loop to process remainder of rawStreamBuffer
                } else {
                  // Incomplete tag! Awaiting more chunks over WebSocket.
                  // DO NOT output anything to console, keep waiting!
                  break;
                }
              } else {
                // No tag start currently in buffer.
                // Check if buffer ends with an incomplete prefix of TAG_START_PREFIX
                var potLen = 0;
                var maxCheck = Math.min(rawStreamBuffer.length, TAG_START_PREFIX.length - 1);
                for (var len = maxCheck; len > 0; len--) {
                  if (TAG_START_PREFIX.indexOf(rawStreamBuffer.slice(-len)) === 0) {
                    potLen = len;
                    break;
                  }
                }

                var toFlush = '';
                if (potLen > 0) {
                  toFlush = rawStreamBuffer.slice(0, -potLen);
                  rawStreamBuffer = rawStreamBuffer.slice(-potLen);
                } else {
                  toFlush = rawStreamBuffer;
                  rawStreamBuffer = '';
                }

                if (toFlush.length > 0) {
                  toFlush = cleanEchoes(toFlush);
                  if (toFlush.length > 0) {
                    addToOutput(toFlush, lRenderOutputAsHTML);
                    numOfMessages += 1;
                  }
                }
                break;
              }
            }
            return;
          }

          if (hasWatchData || !aIsDebugInteractive) {
            rawStreamBuffer += aNewlyReceivedData;

            var WATCH_B64_PREFIX = '<<<COBO_WATCH_DATA_B64:';
            var WATCH_START = '<<<COBO_WATCH_DATA_START>>>';
            var WATCH_END = '<<<COBO_WATCH_DATA_END>>>';

            while (rawStreamBuffer.length > 0) {
              var b64Idx = rawStreamBuffer.indexOf(WATCH_B64_PREFIX);
              if (b64Idx !== -1) {
                if (b64Idx > 0) {
                  var preText = rawStreamBuffer.substring(0, b64Idx);
                  if (preText.length > 0) {
                    addToOutput(preText, lRenderOutputAsHTML);
                    numOfMessages += 1;
                  }
                }
                rawStreamBuffer = rawStreamBuffer.substring(b64Idx);
                var closeIdx = rawStreamBuffer.indexOf('>>>');
                if (closeIdx !== -1) {
                  var b64Content = rawStreamBuffer.substring(WATCH_B64_PREFIX.length, closeIdx);
                  var endOffB64 = closeIdx + 3;
                  if (rawStreamBuffer.substr(endOffB64, 2) === '\r\n') endOffB64 += 2;
                  else if (rawStreamBuffer.charAt(endOffB64) === '\n') endOffB64 += 1;
                  rawStreamBuffer = rawStreamBuffer.substring(endOffB64);
                  try {
                    var parsedData = decodePayload(b64Content);
                    $scope.watchVariables = parsedData.variables || [];
                    $scope.watchStatus = 'done';
                    if (parsedData.hadError) {
                      $scope.watchExecutionError = parsedData.error || { type: 'Error', message: 'Program encountered an error and did not complete' };
                    } else {
                      $scope.watchExecutionError = null;
                    }
                    if (isDebug) {
                      $scope.expandWatchPanel();
                    }
                    $scope.$applyAsync();
                  } catch (e) {
                    $log.error('Error parsing watch data (b64):', e);
                    $scope.watchStatus = 'error';
                  }
                } else {
                  break; // Incomplete, wait for more chunks
                }
              } else {
                // Check legacy start tag
                var sIdx = rawStreamBuffer.indexOf(WATCH_START);
                if (sIdx !== -1) {
                  if (sIdx > 0) {
                    var textBefore = rawStreamBuffer.substring(0, sIdx);
                    if (textBefore.length > 0) {
                      addToOutput(textBefore, lRenderOutputAsHTML);
                      numOfMessages += 1;
                    }
                  }
                  rawStreamBuffer = rawStreamBuffer.substring(sIdx);
                  var eIdx = rawStreamBuffer.indexOf(WATCH_END);
                  if (eIdx !== -1) {
                    var legacyStr = rawStreamBuffer.substring(WATCH_START.length, eIdx).trim();
                    var endOffLeg = eIdx + WATCH_END.length;
                    if (rawStreamBuffer.substr(endOffLeg, 2) === '\r\n') endOffLeg += 2;
                    else if (rawStreamBuffer.charAt(endOffLeg) === '\n') endOffLeg += 1;
                    rawStreamBuffer = rawStreamBuffer.substring(endOffLeg);
                    try {
                      var p = decodePayload(legacyStr);
                      $scope.watchVariables = p.variables || [];
                      $scope.watchStatus = 'done';
                      if (p.hadError) {
                        $scope.watchExecutionError = p.error || { type: 'Error', message: 'Program encountered an error and did not complete' };
                      } else {
                        $scope.watchExecutionError = null;
                      }
                      if (isDebug) {
                        $scope.expandWatchPanel();
                      }
                      $scope.$applyAsync();
                    } catch (e) {
                      $log.error('Error parsing watch data (legacy):', e);
                      $scope.watchStatus = 'error';
                    }
                  } else {
                    break;
                  }
                } else {
                  // Check potential prefix
                  var potLenW = 0;
                  var maxW = Math.min(rawStreamBuffer.length, WATCH_B64_PREFIX.length - 1);
                  for (var lw = maxW; lw > 0; lw--) {
                    if (WATCH_B64_PREFIX.indexOf(rawStreamBuffer.slice(-lw)) === 0 || WATCH_START.indexOf(rawStreamBuffer.slice(-lw)) === 0) {
                      potLenW = lw;
                      break;
                    }
                  }
                  var toFlushW = '';
                  if (potLenW > 0) {
                    toFlushW = rawStreamBuffer.slice(0, -potLenW);
                    rawStreamBuffer = rawStreamBuffer.slice(-potLenW);
                  } else {
                    toFlushW = rawStreamBuffer;
                    rawStreamBuffer = '';
                  }
                  if (toFlushW.length > 0) {
                    addToOutput(toFlushW, lRenderOutputAsHTML);
                    numOfMessages += 1;
                  }
                  break;
                }
              }
            }
            return;
          }

          var outputLength = addToOutput(aNewlyReceivedData, lRenderOutputAsHTML);

          // account for the number of messages
          numOfMessages += 1;
          if(outputLength > maxNumOfMessageCharacters) {
            addToOutput("\n\nYour program output has more than " + maxNumOfMessageCharacters + " characters. That's quite a lot.\n" +
              'For this reason, Codeboard has terminated your program.\n\n', lRenderOutputAsHTML);

            WebsocketSrv.close(true);
          }
        };

        // Function to handle the event of the WS closing
        var onWSCloseCallback = function(aHadError) {
          if (aIsDebugInteractive) {
            // Flush any remaining non-tag output
            if (rawStreamBuffer.length > 0 && rawStreamBuffer.indexOf('<<<COBO_DEBUG_') === -1) {
              var rem = cleanEchoes(rawStreamBuffer);
              if (rem.length > 0) {
                addToOutput(rem, lRenderOutputAsHTML);
                numOfMessages += 1;
              }
            }
            rawStreamBuffer = '';

            $scope.debugInteractiveState.active = false;
            $scope.debugInteractiveState.paused = false;
            $scope.clearActiveExecutionLine();
            if ($scope.watchStatus === 'running' || $scope.watchStatus === 'paused') {
              $scope.watchStatus = 'done';
            }
            $scope.$applyAsync();
          }

          if (hasWatchData || !aIsDebugInteractive) {
            if (rawStreamBuffer.length > 0 && rawStreamBuffer.indexOf('<<<COBO_WATCH_') === -1) {
              addToOutput(rawStreamBuffer, lRenderOutputAsHTML);
              numOfMessages += 1;
            }
            rawStreamBuffer = '';
            if ($scope.watchStatus === 'running') {
              $scope.watchStatus = 'done';
            }
          }

          // Check if terminal output or execution ended in error and code didn't complete
          if (!$scope.watchExecutionError && (aHadError || $scope.hasTerminalExecutionError())) {
            $scope.watchExecutionError = $scope.extractTerminalError() || { type: 'Error', message: 'Program encountered an error and did not complete' };
          }

          if ($scope.watchStatus === 'running') {
            $scope.watchStatus = 'done';
          }
          $scope.$applyAsync();

          // if no message was added via WS, we set a message that the action completed
          if(numOfMessages === 0 && !hasWatchData && !aIsDebugInteractive) {
            if (aHadError) {
              addToOutput('--Session ended: Connection to execution server failed or was lost.--', false);
            } else {
              addToOutput('--Session ended without output.--', false);
            }
          } else if (isDebug) {
            var vCount = ($scope.watchVariables && $scope.watchVariables.length) || 0;
            if (numOfMessages === 0 && !aHadError) {
              addToOutput('-- Program executed in Debug / Watch Mode. (' + vCount + ' variable' + (vCount === 1 ? '' : 's') + ' captured - see Variables Watch tab) --\n', false);
            }
          }

          // Automatically update hints and explanations if previously used in the session
          var hintsPreviouslyUsed = ($scope.aiSessionUsage && $scope.aiSessionUsage.hintsUsed) || ($scope.aiState && $scope.aiState.hintData !== null);
          var explainPreviouslyUsed = ($scope.aiSessionUsage && $scope.aiSessionUsage.explainUsed) || ($scope.aiState && $scope.aiState.explainData !== null);

          if (hintsPreviouslyUsed && typeof $scope.refreshAiHintsAfterRun === 'function') {
            $scope.refreshAiHintsAfterRun();
          }
          if (explainPreviouslyUsed && typeof $scope.refreshAiExplainAfterRun === 'function') {
            $scope.refreshAiExplainAfterRun();
          }

          // we no longer have a stoppableAction
          // send out a msg stoppableActionGone
          // that could trigger that the stop button disappears
          $rootScope.$broadcast(IdeMsgService.msgStoppableActionGone().msg);

          setEnabledActions(1,1,1,1,1);
        };

        WebsocketSrv.connect(aStreamUrl, onWSOpenCallback, onWSDataHandler, onWSCloseCallback);
      };


      /**
       * Calling this function will trigger a saving of the content that's currently
       * displayed in the editor. This should e.g. be done before compiling or
       * submitting a solution.
       */
      var saveCurrentlyDisplayedContent = function() {
        // if the editor is currently displaying a file, we need to store the content first
        if ($scope.ace.currentNodeId !== -1) {
          // if the value is !== -1, then some tab is open
          ProjectFactory.getNode($scope.ace.currentNodeId).content = $scope.ace.editor.getSession().getValue();
        }
      }


      /**
       * Sets the output.
       * Note that the argument renderAsHtml can be overriden by
       * the UI setting "showOutputAsText"
       * @param outputToDisplay the value to display in the output
       * @param renderAsHtml should the output be rendered as html
       */
      var setOutput = function(outputToDisplay, renderAsHtml) {

        $scope.renderHtmlOutput = false;

        if(renderAsHtml && !($scope.uiSettings.showOutputAsText)) {
          $scope.output = '';
          $scope.htmlOutput = $sce.trustAsHtml(outputToDisplay);
          $scope.renderHtmlOutput = true;
        }
        else {
          $scope.output = outputToDisplay;
          $scope.htmlOutput = '';
          $scope.renderHtmlOutput = false;
        }
      };

      // the output in the console of the ide
      setOutput('This will display the output.', false);

      /**
       * Adds the given aOutputToAdd to the existing output
       * @param aOutputToAdd the value to add to the output
       * @param renderAsHtml should the output be rendered as html
       * @return {number} the number of characters displayed in the output
       */
      var addToOutput = function(aOutputToAdd, renderAsHtml) {

        $scope.renderHtmlOutput = false;

        if(renderAsHtml && !($scope.uiSettings.showOutputAsText)) {

          // get the current output and add the new output
          var lConcatOutput = $scope.htmlOutput + aOutputToAdd;
          $scope.htmlOutput = $sce.trustAsHtml(lConcatOutput);
          $scope.renderHtmlOutput = true;
        }
        else {
          $scope.output += aOutputToAdd;
          $scope.renderHtmlOutput = false;
        }

        // if there is an htmlOutput, we need to unwarp it before we can count it's length.
        return $scope.output.length + ($scope.htmlOutput.$$unwrapTrustedValue ? $scope.htmlOutput.$$unwrapTrustedValue().length : 0);
      };


      // check if Websockets are supported; if not, show a warning message
      if ('WebSocket' in window && (typeof WebSocket === 'function' || typeof WebSocket === 'object')) {
        $log.debug('Info: Browser supports WebSockets')
      } else {
        setOutput('Warning: your browser does not support WebSockets.\n' +
          'This may cause Codeboard to not work properly.\n' +
          'Please consider updating to a newer browser.', false);
      }


      /**
       * Function that executes a compilation of the current project.
       * @param runCleanCompile if true, a clean-compilation will be requested
       */
      var compileProject = function (runCleanCompile, isDebugWatch, isDebugInteractive, debugBreakpoints) {

        // make sure we saved the content before compiling
        saveCurrentlyDisplayedContent();

        // remove previous compilation results
        if (isDebugInteractive) {
          setOutput('Starting interactive debugger...\n', false);
          $scope.watchStatus = 'running';
          $scope.watchVariables = [];
          $scope.watchExecutionError = null;
          $scope.debugInteractiveState.active = true;
          $scope.debugInteractiveState.paused = false;
          $scope.expandWatchPanel();
        } else if (isDebugWatch) {
          setOutput('Running with Debug & Variables Watch...\n', false);
          $scope.watchStatus = 'running';
          $scope.watchVariables = [];
          $scope.watchExecutionError = null;
          $scope.expandWatchPanel();
        } else {
          setOutput('Waiting for results...', false);
          if (!$scope.isCompilationNeeded()) {
            $scope.watchStatus = 'running';
            $scope.watchExecutionError = null;
          }
        }

        // disable all actions till the compile request is completed
        setEnabledActions(0,0,0,0,0);

        // the factory makes the call to the server, returns a promise
        var promise = ProjectFactory.compileProject(runCleanCompile, isDebugWatch, isDebugInteractive, debugBreakpoints);

        // handler for when the promise is resolved
        promise.then(
          function (data) { // note: we only get the data because the resolution to 'then' indicates that the call was successful; thus no header information

            //
            ideState.stopUrl = data.stopUrl;

            // the success case gives us a url to the Mantra WebSocket and a url how to start the container
            var isDebug = !!(isDebugWatch || isDebugInteractive);
            var hasWatchData = isDebug || !($scope.isCompilationNeeded());
            displayWSOutputStream(data.streamUrl, data.startUrl, !($scope.isCompilationNeeded()), hasWatchData, isDebugInteractive, isDebug);
          },
          function (reason) {
            // the error callback
            $log.debug('Error while trying to run your program. The server responded:\n' + reason);

            setOutput('Error while trying to run your program. The server responded:\n' + reason, false);
            $scope.watchStatus = 'error';
            $scope.watchExecutionError = { type: 'Server Error', message: reason || 'Failed to start execution' };
            if (isDebugInteractive) {
              $scope.debugInteractiveState.active = false;
              $scope.debugInteractiveState.paused = false;
              $scope.clearActiveExecutionLine();
            }

            // disable the action to send another compile request
            setEnabledActions(1,0,0,1,0);

            // make sure all listeners know that there's no stoppable action available
            $rootScope.$broadcast(IdeMsgService.msgStoppableActionGone().msg);
          }
        );
      };


      /**
       * Function that executes a "run" of the current project.
       */
      var runProject = function () {

        // remove previous output message
        setOutput('Waiting for results...', false);
        $scope.watchExecutionError = null;
        if (!$scope.isCompilationNeeded()) {
          $scope.watchStatus = 'running';
        }

        // disable all actions while we wait for the request to complete
        setEnabledActions(0,0,0,0,0);

        ProjectFactory
          .runProject()
          .then(function (data) { // note: we only get the data because the resolution to 'then' indicates that the call was successful; thus no header information

            // set the Url on how to stop the current run-action
            ideState.stopUrl = data.stopUrl;

            // the success case gives us a url to the Mantra WebSocket and a url how to start the container
            displayWSOutputStream(data.streamUrl, data.startUrl, true, !($scope.isCompilationNeeded()), false, false);
          },
          function (reason) {
            // the error callback
            $log.debug('Error when trying to run your program. The server responded:\n' + reason);

            // display the error to the user
            setOutput('Error when trying to run your program. The server responded:\n' + reason, false);

            // something went wrong while trying to run the program (maybe it was deleted?)
            // so we only allow the user to compile
            setEnabledActions(1,0,0,1,0);

            // make sure all listeners know that there's no stoppable action available
            $rootScope.$broadcast(IdeMsgService.msgStoppableActionGone().msg);
          }
        );

        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      };


      /**
       * Tests the current project
       */
      var testProject = function() {
        // make sure we save the current content before submitting
        saveCurrentlyDisplayedContent();

        // update the message in the console
        setOutput('Testing your solution. This might take a few seconds. Please wait...', false);

        // disable all other actions while we wait for the test to complete
        setEnabledActions(0,0,0,0,0);

        // test the project
        var promise = ProjectFactory.testProject();
        promise.then(
          function(data) {
            $log.debug('Testing successful.');

            if(data.compilationError) {
              // a compilation error occured and thus the tests will not have been run
              // we display the compilation error
              setOutput('Testing failed. Your program does not compile.\nFix all compilation errors and try again.\n\n--- Details ---\n\n' + data.outputCompiler, false);
            } else {
              setOutput('Number of passing tests: ' + data.numTestsPassing + '\nNumber of failing tests: ' + data.numTestsFailing + '\n\n--- Details ---\n\n' + data.output, false);
            }

            // enable all actions except running
            setEnabledActions(1,0,1,1,1);
          },
          function(reason) {
            $log.debug('Error while trying to test your program. The server responded:\n' + reason);

            setOutput('Error while trying to test your program. The server responded:\n' + reason, false);

            // something went wrong so we only enable compilation and testing again
            setEnabledActions(1,0,1,1,0);
          }
        )
      }


      /**
       * Execute the "tool" action on the current project
       */
      var toolAction = function() {
        // make sure we save the current content before submitting
        saveCurrentlyDisplayedContent();

        // update the message in the console
        setOutput('Analyzing your project. This might take a few seconds. Please wait...', false);

        // disable all other actions while we wait for the test to complete
        setEnabledActions(0,0,0,0,0);

        // test the project
        var promise = ProjectFactory.toolAction();
        promise.then(
          function(data) {
            $log.debug('Tool action successful.');

            if(data.compilationError) {

              // a compilation error occured and thus the tests will not have been run
              // we display the compilation error
              setOutput('Analysis failed. Your program does not compile.\nFix all compilation errors and try again.\n\n--- Details ---\n\n' + data.outputCompiler, false);
            } else {
              // setOutput('Number of passing tests: ' + data.numTestsPassing + '\nNumber of failing tests: ' + data.numTestsFailing + '\n\n--- Details ---\n\n' + data.output, false);
              setOutput(data.output, false);
            }

            // enable all actions except running
            setEnabledActions(1,0,1,1,1);
          },
          function(reason) {
            $log.debug('Error while running the tool-action on your program. The server responded:\n' + reason);

            setOutput('Error while running the requested action on your program. The server responded:\n' + reason, false);

            // something went wrong so we only enable compilation and testing again
            setEnabledActions(1,0,1,1,0);
          }
        )
      };


      /**
       * Submits the current project (e.g. for grading).
       */
      var submitProject = function () {
        // make sure we save the current content before submitting
        saveCurrentlyDisplayedContent();

        // update the message in the console
        setOutput('Submitting your solution. This might take a few seconds. Please wait...', false);

        // disable all other actions while we wait for the submission to complete
        setEnabledActions(0,0,0,0,0);

        // submit the project
        var promise = ProjectFactory.submitProject();
        promise.then(
          function(data) {
            $log.debug('Submission successful.');
            setOutput(data.msg, false);

            // enable compilation and submission (not running, because what the submission compiles might differ from the last compilation if the user changed something; that could be confusing for the user)
            setEnabledActions(1,0,1,1,1);
          },
          function(reason) {
            $log.debug('Submission failed.' + reason.data.msg);
            setOutput(reason.data.msg, false);

            // the submission failed; because we don't know why, we enable compilation and submission
            setEnabledActions(1,0,1,1,1);
          }
        )
      }


      /** Function to stop an action (e.g. run); Requires that ideState.stopUrl is set */
      var stopAction = function stopAction() {
        if (ideState.stopUrl) {

          $http.get(ideState.stopUrl)
            .success(function(data, status, headers, config){
              addToOutput('\n\n--Program stopped--', true)
            })
            .error(function(data, status, headers, config) {
              $log.debug('An error occurred while trying to stop your program.');
              addToOutput('\n\nAn error occurred while trying to stop your program.', true);
            });
        }
      };


      // we need a way to hold some state of the IDE; this object contains the states that are required
      var ideState = {
        // if the user clicks an action (e.g. compile, run), this variable can be set to indicate that the action supports user-stopping
        actionAllowsForStopping: false,
        // the Url that must be called to stop an action
        stopUrl: ''
      };


      $scope.projectName = ProjectFactory.getProject().name;

      $scope.ace = {
        currentNodeId: -1,
        editor: null,
        isVisible: false // by default, the editor is hidden
      };


      /**
       * Function that's called when the ace editor is loaded the first time.
       * This comes as part of the ace-angular wrapper.
       * @param aEditor the ace editor instance
       */
      $scope.aceLoaded = function (aEditor) {
        // we store access to the ace instance
        $scope.ace.editor = aEditor;
        setupAceGutterBreakpoints(aEditor);
      };


      /** Settings for different UI elements, e.g. should buttons be visible */
      $scope.uiSettings = {

        // do we show the submit button?
        showSubmissionBtn: projectData.isSubmissionAllowed,

        // by default we also render the output as Html; this setting does not get persisted
        showOutputAsText: false
      };

      // state variables to indicate which actions in the IDE are disabled
      $scope.disabledActions = {
        compile: false,
        run: true,
        stop: true,
        test: true,
        tool: false,
        submit: true
      };

      // state variables to indicate which actions in the IDE are hidden
      $scope.hiddenActions = {
        compileDynamic: false,
        run: false,
        stop: true
      };


      /** Settings for Teaching Mode (Lecture / Presentation and Student Preview) */
      $scope.teachingMode = {
        isPresentation: false,
        isStudentPreview: false,
        isReadOnly: false,
        previousFontSize: '12px',
        presentationFontSize: 18,
        watchFontSize: 16,
        terminalFontSize: 16
      };

      /**
       * Toggles Lecture / Presentation Mode.
       * Expands editor view, enlarges font size, and collapses tree view pane.
       */
      $scope.togglePresentationMode = function () {
        // Enforce mutual exclusivity: exit Student Preview before entering Lecture Mode
        if (!$scope.teachingMode.isPresentation && $scope.teachingMode.isStudentPreview) {
          $scope.teachingMode.isStudentPreview = false;
          $rootScope.$broadcast('teaching:studentPreviewChanged', false);
        }

        $scope.teachingMode.isPresentation = !$scope.teachingMode.isPresentation;
        $log.debug('Teaching mode toggle: isPresentation =', $scope.teachingMode.isPresentation);

        // Adjust editor font size safely
        try {
          if ($scope.teachingMode.isPresentation) {
            $scope.teachingMode.previousFontSize = ($scope.aceEditorSettings && $scope.aceEditorSettings.fontSize) ? $scope.aceEditorSettings.fontSize : '12px';
            if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.setFontSize === 'function') {
              $scope.ace.editor.setFontSize($scope.teachingMode.presentationFontSize + 'px');
            }
          } else {
            if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.setFontSize === 'function') {
              $scope.ace.editor.setFontSize($scope.teachingMode.previousFontSize || '12px');
            }
            if ($scope.teachingMode.isReadOnly) {
              $scope.teachingMode.isReadOnly = false;
              if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.setReadOnly === 'function') {
                $scope.ace.editor.setReadOnly(false);
              }
            }
          }
        } catch (fontErr) {
          $log.warn('Could not adjust font size:', fontErr);
        }

        // Collapse or expand tree view pane via Kendo Splitter
        try {
          var treeSplitterElem = document.getElementById('ideTreeEditorSplitter') || document.getElementById('ideMiddleHorizontalSplitter');
          if (treeSplitterElem && window.jQuery) {
            var kTreeSplitter = window.jQuery(treeSplitterElem).data('kendoSplitter');
            if (kTreeSplitter) {
              if ($scope.teachingMode.isPresentation) {
                kTreeSplitter.collapse('#ideTreeviewPartOfMiddlePart');
              } else {
                kTreeSplitter.expand('#ideTreeviewPartOfMiddlePart');
              }
            }
          }
          var watchSplitterElem = document.getElementById('ideMiddleHorizontalSplitter');
          if (watchSplitterElem && window.jQuery) {
            var kWatchSplitter = window.jQuery(watchSplitterElem).data('kendoSplitter');
            if (kWatchSplitter) {
              var watchPane = window.jQuery('#ideWatchPartOfMiddlePart');
              if (watchPane.length) {
                if ($scope.teachingMode.isPresentation) {
                  kWatchSplitter.size(watchPane, '420px');
                } else {
                  kWatchSplitter.size(watchPane, '380px');
                }
              }
            }
          }
        } catch (splitErr) {
          $log.warn('Could not toggle splitter pane:', splitErr);
        }

        // Resize editor
        try {
          if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.resize === 'function') {
            $timeout(function () {
              try { $scope.ace.editor.resize(); } catch (e) {}
            }, 100);
          }
        } catch (resizeErr) {
          $log.warn('Could not resize editor:', resizeErr);
        }

        // Apply or remove presentation font styles immediately
        $scope.applyPresentationFonts();
      };

      /**
       * Injects dynamic CSS rules directly into document.head so font adjustments
       * to the Watch Panel and Terminal Output take effect IMMEDIATELY on click.
       */
      $scope.applyPresentationFonts = function() {
        var styleEl = document.getElementById('cobo-dynamic-presentation-fonts');
        if (!$scope.teachingMode || !$scope.teachingMode.isPresentation) {
          if (styleEl && styleEl.parentNode) {
            styleEl.parentNode.removeChild(styleEl);
          }
          return;
        }

        var watchSize = $scope.teachingMode.watchFontSize || 16;
        var termSize = $scope.teachingMode.terminalFontSize || 16;

        var cssRules = [
          '/* Dynamic Watch Panel Scaling */',
          '#ideWatchPartOfMiddlePart, #ideWatchPartOfMiddlePart .ideWatchContent { font-size: ' + watchSize + 'px !important; }',
          '#ideWatchPartOfMiddlePart .ideWatchHeader > div:first-child { font-size: ' + Math.round(watchSize * 1.15) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .ideWatchHeader .badge { font-size: ' + Math.round(watchSize * 0.72) + 'px !important; padding: 3px 8px !important; }',
          '#ideWatchPartOfMiddlePart .ideWatchHeader .btn { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .ideWatchToolbar .btn { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .ideWatchToolbar input { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; height: auto !important; padding: 4px 8px !important; }',
          '#ideWatchPartOfMiddlePart .panel-heading span[style*="font-family: monospace"] { font-size: ' + watchSize + 'px !important; }',
          '#ideWatchPartOfMiddlePart .panel-heading .label, #ideWatchPartOfMiddlePart .panel-heading .btn { font-size: ' + Math.round(watchSize * 0.72) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .panel-body, #ideWatchPartOfMiddlePart .panel-body div { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; line-height: 1.45 !important; }',
          '#ideWatchPartOfMiddlePart .cobo-df-table, #ideWatchPartOfMiddlePart .table, #ideWatchPartOfMiddlePart th, #ideWatchPartOfMiddlePart td { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .alert, #ideWatchPartOfMiddlePart div[style*="background: #e8f4fd"], #ideWatchPartOfMiddlePart div[style*="background: #f4faf6"] { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '#ideWatchPartOfMiddlePart div[style*="background: #e8f4fd"] .badge, #ideWatchPartOfMiddlePart div[style*="background: #f4faf6"] .badge { font-size: ' + Math.round(watchSize * 0.72) + 'px !important; }',
          '#ideWatchPartOfMiddlePart .text-center p { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '.modal .cobo-df-table, .modal .table, .modal th, .modal td { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',
          '.modal [style*="max-width: 1100px"] h4 { font-size: ' + Math.round(watchSize * 1.15) + 'px !important; }',
          '.modal [style*="max-width: 1100px"] div, .modal [style*="max-width: 1100px"] span, .modal [style*="max-width: 1100px"] small { font-size: ' + Math.round(watchSize * 0.85) + 'px !important; }',

          '/* Dynamic Terminal Output Scaling */',
          '.ideFooter, .ideFooter .ideOutput, .ideFooter .ideOutputText { font-size: ' + termSize + 'px !important; line-height: 1.45 !important; }',
          '.ideFooter .ideOutput table, .ideFooter .ideOutput td, .ideFooter .ideOutput th, .ideFooter .ideOutput pre, .ideFooter .ideOutput code { font-size: ' + termSize + 'px !important; line-height: 1.45 !important; }',
          '.ideFooter .ideFooterHeader > div:first-child { font-size: ' + Math.max(11, Math.round(termSize * 0.85)) + 'px !important; }',
          '.ideFooter .ideFooterHeader .btn { font-size: ' + Math.max(11, Math.round(termSize * 0.85)) + 'px !important; }',
          '.ideFooter #idFooterUserInput { font-size: ' + termSize + 'px !important; height: ' + (termSize + 8) + 'px !important; }',
          '.ideFooter #idFooterSendBtn { font-size: ' + Math.max(11, Math.round(termSize * 0.85)) + 'px !important; height: ' + (termSize + 8) + 'px !important; }',
          '.ideFooter .ideOutput { top: 32px !important; bottom: ' + (termSize + 14) + 'px !important; }'
        ].join('\n');

        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.id = 'cobo-dynamic-presentation-fonts';
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = cssRules;
      };

      /**
       * Returns dynamic CSS variables and base font-size for the Watch panel in Lecture / Presentation mode.
       * Scales typography, headings, tables, and badges based on watchFontSize.
       */
      $scope.getWatchPresentationStyle = function() {
        if (!$scope.teachingMode || !$scope.teachingMode.isPresentation) {
          return {};
        }
        var size = $scope.teachingMode.watchFontSize || 16;
        return {
          'font-size': size + 'px',
          '--cobo-watch-font-base': size + 'px',
          '--cobo-watch-font-lg': Math.round(size * 1.15) + 'px',
          '--cobo-watch-font-sm': Math.round(size * 0.85) + 'px',
          '--cobo-watch-font-xs': Math.round(size * 0.72) + 'px'
        };
      };

      /**
       * Returns dynamic CSS variables and base font-size for the Terminal Output in Lecture / Presentation mode.
       * Scales output stream, preformatted text, HTML tables, and user input based on terminalFontSize.
       */
      $scope.getTerminalPresentationStyle = function() {
        if (!$scope.teachingMode || !$scope.teachingMode.isPresentation) {
          return {};
        }
        var size = $scope.teachingMode.terminalFontSize || 16;
        return {
          'font-size': size + 'px',
          '--cobo-terminal-font-base': size + 'px',
          '--cobo-terminal-font-sm': Math.max(11, Math.round(size * 0.85)) + 'px'
        };
      };

      /**
       * Adjusts Code Editor font size up or down in Lecture Mode.
       */
      $scope.adjustPresentationFont = function (delta) {
        var newSize = $scope.teachingMode.presentationFontSize + delta;
        if (newSize >= 12 && newSize <= 36) {
          $scope.teachingMode.presentationFontSize = newSize;
          try {
            if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.setFontSize === 'function') {
              $scope.ace.editor.setFontSize(newSize + 'px');
            }
          } catch (e) {
            $log.warn('Could not set font size:', e);
          }
        }
      };

      /**
       * Adjusts Variables Watch panel font size up or down in Lecture Mode.
       */
      $scope.adjustWatchFontSize = function (delta) {
        var current = $scope.teachingMode.watchFontSize || 16;
        var newSize = current + delta;
        if (newSize >= 11 && newSize <= 32) {
          $scope.teachingMode.watchFontSize = newSize;
          $scope.applyPresentationFonts();
        }
      };

      /**
       * Adjusts Terminal Output font size up or down in Lecture Mode.
       */
      $scope.adjustTerminalFontSize = function (delta) {
        var current = $scope.teachingMode.terminalFontSize || 16;
        var newSize = current + delta;
        if (newSize >= 11 && newSize <= 32) {
          $scope.teachingMode.terminalFontSize = newSize;
          $scope.applyPresentationFonts();
        }
      };

      /**
       * Toggles Read-Only lock to prevent accidental typing during lectures.
       */
      $scope.togglePresentationReadOnly = function () {
        $scope.teachingMode.isReadOnly = !$scope.teachingMode.isReadOnly;
        try {
          if ($scope.ace && $scope.ace.editor && typeof $scope.ace.editor.setReadOnly === 'function') {
            $scope.ace.editor.setReadOnly($scope.teachingMode.isReadOnly);
          }
        } catch (e) {
          $log.warn('Could not toggle read-only:', e);
        }
      };

      /**
       * Toggles Student Preview Mode for Project Owners.
       */
      $scope.togglePreviewStudent = function () {
        // Enforce mutual exclusivity: exit Lecture Mode before entering Student Preview
        if (!$scope.teachingMode.isStudentPreview && $scope.teachingMode.isPresentation) {
          $scope.togglePresentationMode();
        }

        $scope.teachingMode.isStudentPreview = !$scope.teachingMode.isStudentPreview;
        $log.debug('Teaching mode toggle: isStudentPreview =', $scope.teachingMode.isStudentPreview);
        $rootScope.$broadcast('teaching:studentPreviewChanged', $scope.teachingMode.isStudentPreview);
      };


      /** Settings and state for Debug & Variables Watch Mode */
      $scope.activeBottomTab = 'terminal'; // 'terminal' or 'watch'
      $scope.watchVariables = [];
      $scope.watchStatus = 'idle'; // 'idle', 'running', 'done', 'error'
      $scope.watchExecutionError = null; // { type: '...', message: '...' } or null
      $scope.watchFilterText = '';
      $scope.watchTypeFilter = 'all'; // 'all', 'dataframe', 'dict', 'list'
      $scope.selectedDataFrame = null;

      $scope.isWatchPanelOpen = false;

      $scope.expandWatchPanel = function() {
        try {
          $scope.isWatchPanelOpen = true;
          var splitterElem = document.getElementById('ideMiddleHorizontalSplitter');
          if (splitterElem && window.jQuery) {
            var kSplitter = window.jQuery(splitterElem).data('kendoSplitter');
            if (kSplitter) {
              var pane = window.jQuery('#ideWatchPartOfMiddlePart');
              if (pane.length) {
                var paneData = pane.data('pane') || {};
                paneData.collapsible = true;
                pane.data('pane', paneData);
              }
              kSplitter.expand('#ideWatchPartOfMiddlePart');
              $timeout(function() {
                $scope.splitterResizeEvent();
              }, 50);
            }
          }
        } catch (e) {
          $log.warn('Could not expand watch panel:', e);
        }
      };

      $scope.collapseWatchPanel = function() {
        try {
          $scope.isWatchPanelOpen = false;
          var splitterElem = document.getElementById('ideMiddleHorizontalSplitter');
          if (splitterElem && window.jQuery) {
            var kSplitter = window.jQuery(splitterElem).data('kendoSplitter');
            if (kSplitter) {
              var pane = window.jQuery('#ideWatchPartOfMiddlePart');
              if (pane.length) {
                var paneData = pane.data('pane') || {};
                paneData.collapsible = true;
                pane.data('pane', paneData);
              }
              kSplitter.collapse('#ideWatchPartOfMiddlePart');
              $timeout(function() {
                $scope.splitterResizeEvent();
              }, 50);
            }
          }
        } catch (e) {
          $log.warn('Could not collapse watch panel:', e);
        }
      };

      $scope.toggleWatchPanel = function() {
        try {
          var splitterElem = document.getElementById('ideMiddleHorizontalSplitter');
          if (splitterElem && window.jQuery) {
            var kSplitter = window.jQuery(splitterElem).data('kendoSplitter');
            if (kSplitter) {
              var pane = window.jQuery('#ideWatchPartOfMiddlePart');
              var paneData = pane.data('pane') || {};
              paneData.collapsible = true;
              pane.data('pane', paneData);

              var isCollapsed = false;
              if (paneData.collapsed) {
                isCollapsed = true;
              } else if (pane.width() === 0 || pane.is(':hidden') || pane.css('display') === 'none' || pane.hasClass('k-state-collapsed')) {
                isCollapsed = true;
              }
              if (isCollapsed) {
                $scope.expandWatchPanel();
              } else {
                $scope.collapseWatchPanel();
              }
            }
          }
        } catch (e) {
          $log.warn('Could not toggle watch panel:', e);
        }
      };

      $scope.onSplitterExpand = function(e) {
        if (e && e.pane && (e.pane.id === 'ideWatchPartOfMiddlePart' || window.jQuery(e.pane).is('#ideWatchPartOfMiddlePart'))) {
          $scope.isWatchPanelOpen = true;
          $scope.$applyAsync();
        }
      };

      $scope.onSplitterCollapse = function(e) {
        if (e && e.pane && (e.pane.id === 'ideWatchPartOfMiddlePart' || window.jQuery(e.pane).is('#ideWatchPartOfMiddlePart'))) {
          $scope.isWatchPanelOpen = false;
          $scope.$applyAsync();
        }
      };

      var initWatchPanelClosed = function() {
        [60, 200, 500, 1000].forEach(function(t) {
          $timeout(function() {
            if (!$scope.isWatchPanelOpen) {
              $scope.collapseWatchPanel();
            }
          }, t);
        });
      };
      initWatchPanelClosed();

      // -------------------------------------------------------------
      // AI Pedagogical Tutor Controller Logic
      // -------------------------------------------------------------
      $scope.activeRightDrawerTab = 'watch'; // 'watch' or 'ai'

      $scope.aiSessionUsage = {
        hintsUsed: false,
        explainUsed: false,
        lastExplainMode: 'all', // 'all' or 'line'
        lastExplainLine: null,
        updatingHints: false,
        updatingExplain: false
      };

      $scope.aiState = {
        mode: 'hints', // 'hints' | 'explain' | 'predict'
        loading: false,
        error: null,
        hintLevel: 3, // Tier 3 by default
        hintData: null,
        predictData: null,
        predictSelectedOption: null,
        predictResultChecked: false,
        isThinkingQuestions: false,
        predictProgress: {
          percent: 0,
          stageText: 'Ready',
          step: 0
        },
        askedQuestions: [],
        explainData: null,
        explainMode: 'all', // 'all' or 'line'
        explainedLineNumber: null,
        chatMessages: [
          { role: 'assistant', content: 'Hello! I am your AI Socratic Tutor. How can I help guide your thinking on this code?' }
        ],
        chatInput: ''
      };

      $scope.setRightDrawerTab = function(tab) {
        $scope.activeRightDrawerTab = tab;
      };

      $scope.setAiMode = function(mode) {
        $scope.aiState.mode = mode;
        $scope.aiState.error = null;
        if (mode === 'hints') {
          $scope.aiSessionUsage.hintsUsed = true;
        } else if (mode === 'explain') {
          $scope.aiSessionUsage.explainUsed = true;
        }
      };

      $scope.openAiTutor = function(mode) {
        $scope.expandWatchPanel();
        $scope.activeRightDrawerTab = 'ai';
        if (mode) {
          $scope.setAiMode(mode);
        } else if ($scope.hasTerminalError() && !$scope.aiState.hintData) {
          $scope.setAiMode('hints');
        }
      };

      $scope.openAiTutorWithCurrentError = function() {
        $scope.aiSessionUsage.hintsUsed = true;
        $scope.openAiTutor('hints');
        $scope.requestHintLadder(3, true);
      };

      $scope.hasTerminalError = function() {
        var out = $scope.output || '';
        if (!out || !out.trim()) return false;
        return /(?:Error|Exception|Traceback|Warning|failed|abort|exit status [1-9]|line \d+, in)/i.test(out);
      };

      $scope.hasTerminalExecutionError = function() {
        var out = $scope.output || '';
        if (!out || !out.trim()) return false;
        return /(?:Traceback \(most recent call last\)|(?:\b(?:[A-Za-z]+Error|[A-Za-z]+Exception):\s*[^\n]+)|exit status [1-9]|Terminated|Aborted)/i.test(out);
      };

      $scope.extractTerminalError = function() {
        var out = $scope.output || '';
        if (!out) return null;
        var match = out.match(/(?:^|\n)([A-Za-z]+Error|[A-Za-z]+Exception):\s*([^\n\r]+)/);
        if (match) {
          return { type: match[1], message: match[2].trim() };
        }
        if (/Traceback/i.test(out)) {
          return { type: 'Runtime Error', message: 'Program threw an unhandled exception' };
        }
        return null;
      };

      function getCurrentEditorCode() {
        try {
          if ($scope.ace && $scope.ace.editor && $scope.ace.editor.getSession()) {
            var val = $scope.ace.editor.getSession().getValue();
            if (val && typeof val === 'string' && val.trim().length > 0) {
              return val;
            }
          }
        } catch (e) {}

        // Fallback: retrieve code from ProjectFactory
        try {
          var prj = ProjectFactory.getProject();
          if (prj && prj.files) {
            var curFile = getCurrentFilename();
            for (var i = 0; i < prj.files.length; i++) {
              if (prj.files[i].filename === curFile && prj.files[i].content) {
                return prj.files[i].content;
              }
            }
            for (var j = 0; j < prj.files.length; j++) {
              if (prj.files[j].filename === 'main.py' && prj.files[j].content) {
                return prj.files[j].content;
              }
            }
          }
        } catch (e2) {}

        return '';
      }

      function getAllProjectFiles() {
        saveCurrentlyDisplayedContent();
        var files = [];
        try {
          var prj = ProjectFactory.getProject();
          if (prj && prj.files) {
            var allNodes = ProjectFactory.getNodeArray ? ProjectFactory.getNodeArray(prj.files) : prj.files;
            for (var i = 0; i < allNodes.length; i++) {
              var node = allNodes[i];
              if (node && !node.isFolder && node.filename) {
                var content = node.content || '';
                if ($scope.ace && $scope.ace.currentNodeId === node.id && $scope.ace.editor && $scope.ace.editor.getSession()) {
                  try {
                    content = $scope.ace.editor.getSession().getValue();
                  } catch (e) {}
                } else if (node.session && typeof node.session.getValue === 'function') {
                  try {
                    content = node.session.getValue();
                  } catch (e2) {}
                }
                var p = (node.path ? node.path + '/' : '') + node.filename;
                p = p.replace(/^\/+/, '');
                files.push({
                  filename: p,
                  content: content
                });
              }
            }
          }
        } catch (e3) {}
        return files;
      }

      function getMainProgramCode() {
        var targetFile = getMainFilename();
        // 1. If currently active editor file IS target file (or main.py), return real-time Ace content
        try {
          var curFn = getCurrentFilename();
          if ((curFn === targetFile || curFn === 'main.py') && $scope.ace && $scope.ace.editor && $scope.ace.editor.getSession()) {
            var val = $scope.ace.editor.getSession().getValue();
            if (val && typeof val === 'string' && val.trim().length > 0) {
              return val;
            }
          }
        } catch (e) {}

        // 2. Search ProjectFactory nodes for target file (session or content)
        try {
          var prj = ProjectFactory.getProject();
          if (prj && prj.files) {
            var allNodes = ProjectFactory.getNodeArray ? ProjectFactory.getNodeArray(prj.files) : prj.files;
            for (var i = 0; i < allNodes.length; i++) {
              var node = allNodes[i];
              if (node && (node.filename === targetFile || node.filename === 'main.py')) {
                if (node.session && typeof node.session.getValue === 'function') {
                  var sessionVal = node.session.getValue();
                  if (sessionVal && sessionVal.trim().length > 0) return sessionVal;
                }
                if (node.content && typeof node.content === 'string' && node.content.trim().length > 0) {
                  return node.content;
                }
              }
            }
            // If target file not found, search for any .py file
            for (var j = 0; j < allNodes.length; j++) {
              var pyNode = allNodes[j];
              if (pyNode && pyNode.filename && pyNode.filename.slice(-3) === '.py') {
                if (pyNode.session && typeof pyNode.session.getValue === 'function') {
                  var pyVal = pyNode.session.getValue();
                  if (pyVal && pyVal.trim().length > 0) return pyVal;
                }
                if (pyNode.content && typeof pyNode.content === 'string' && pyNode.content.trim().length > 0) {
                  return pyNode.content;
                }
              }
            }
          }
        } catch (e2) {}

        // 3. Fallback to active editor code
        return getCurrentEditorCode();
      }

      function getMainFilename() {
        var cur = getCurrentFilename();
        if (cur === 'main.py') return 'main.py';
        try {
          var prj = ProjectFactory.getProject();
          if (prj && prj.files) {
            var allNodes = ProjectFactory.getNodeArray ? ProjectFactory.getNodeArray(prj.files) : prj.files;
            for (var i = 0; i < allNodes.length; i++) {
              if (allNodes[i] && allNodes[i].filename === 'main.py') return 'main.py';
            }
            for (var j = 0; j < allNodes.length; j++) {
              if (allNodes[j] && allNodes[j].filename && allNodes[j].filename.slice(-3) === '.py') {
                return allNodes[j].filename;
              }
            }
          }
        } catch (e) {}
        return 'main.py';
      }

      function getSelectedEditorCode() {
        try {
          if ($scope.ace && $scope.ace.editor) {
            return $scope.ace.editor.getSelectedText();
          }
        } catch (e) {}
        return '';
      }

      function getCurrentFilename() {
        try {
          if ($scope.ace && $scope.ace.currentNodeId !== -1) {
            var node = ProjectFactory.getNode($scope.ace.currentNodeId);
            if (node && node.filename) return node.filename;
          }
        } catch (e) {}

        try {
          if ($scope.tabs && $scope.tabs.length > 0) {
            for (var i = 0; i < $scope.tabs.length; i++) {
              if ($scope.tabs[i].isActive && $scope.tabs[i].name) {
                return $scope.tabs[i].name;
              }
            }
            if ($scope.tabs[0] && $scope.tabs[0].name) {
              return $scope.tabs[0].name;
            }
          }
        } catch (e2) {}

        return 'main.py';
      }

      // Feature 1: Hints (Tier 3 by default, runs code to check for warnings and errors)
      $scope.requestHintLadder = function(level, useExistingOutput) {
        $scope.aiSessionUsage.hintsUsed = true;
        level = 3; // Tier 3 by default
        $scope.aiState.hintLevel = 3;
        $scope.aiState.error = null;
        $scope.aiState.loading = true;

        saveCurrentlyDisplayedContent();

        var isRecheck = !useExistingOutput;
        var existingOutput = $scope.output || '';
        var errOutput = (!isRecheck && $scope.hasTerminalError()) ? existingOutput : '';

        var targetFile = getMainFilename();
        var mainCode = getMainProgramCode();

        var payload = {
          code: mainCode,
          errorOutput: errOutput,
          forceRecheck: isRecheck,
          useExistingOutput: !isRecheck,
          variables: isRecheck ? [] : ($scope.watchVariables || []),
          targetFilename: targetFile,
          files: getAllProjectFiles(),
          level: 3
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/hint-ladder', payload)
          .then(function(res) {
            $scope.aiState.loading = false;
            $scope.aiState.hintData = res.data;
            if (res.data && typeof res.data.runtimeOutput === 'string' && isRecheck) {
              setOutput(res.data.runtimeOutput, false);
            }
            if (res.data && res.data.hasError === false) {
              $scope.watchExecutionError = null;
              $scope.watchStatus = 'done';
            } else if (res.data && res.data.hasError === true) {
              $scope.watchExecutionError = {
                type: res.data.errorType || 'Error',
                message: (res.data.errorType || 'Error') + ' encountered'
              };
            }
            $scope.$applyAsync();
          })
          .catch(function(err) {
            $scope.aiState.loading = false;
            $scope.aiState.error = (err.data && err.data.error) ? err.data.error : 'Failed to get hint';
          });
      };

      // Manage dynamic progress indication while thinking about questions
      var predictProgressTimer = null;

      $scope.stopPredictProgress = function() {
        if (predictProgressTimer) {
          $timeout.cancel(predictProgressTimer);
          predictProgressTimer = null;
        }
      };

      $scope.startPredictProgress = function() {
        $scope.stopPredictProgress();
        $scope.aiState.isThinkingQuestions = true;
        $scope.aiState.predictProgress = {
          percent: 8,
          stageText: 'Inspecting code logic and structure...',
          step: 1
        };

        var startTime = Date.now();
        var tick = function() {
          if (!$scope.aiState.isThinkingQuestions) return;

          var elapsed = (Date.now() - startTime) / 1000;
          var pct = 8;
          var stage = 'Inspecting code logic and structure...';
          var step = 1;

          if (elapsed < 3) {
            pct = Math.round(8 + (elapsed / 3) * 17);
            stage = 'Inspecting code logic and structure...';
            step = 1;
          } else if (elapsed < 7) {
            pct = Math.round(25 + ((elapsed - 3) / 4) * 30);
            stage = 'Formulating practical comprehension questions...';
            step = 2;
          } else if (elapsed < 12) {
            pct = Math.round(55 + ((elapsed - 7) / 5) * 23);
            stage = 'Composing multiple-choice options & explanations...';
            step = 3;
          } else if (elapsed < 16) {
            pct = Math.round(78 + ((elapsed - 12) / 4) * 12);
            stage = 'Reviewing questions batch for your code...';
            step = 4;
          } else {
            pct = Math.min(96, Math.round(90 + (1 - Math.exp(-(elapsed - 16) / 8)) * 6));
            stage = 'Finalizing questions batch...';
            step = 4;
          }

          $scope.aiState.predictProgress.percent = pct;
          $scope.aiState.predictProgress.stageText = stage;
          $scope.aiState.predictProgress.step = step;

          predictProgressTimer = $timeout(tick, 300);
        };

        predictProgressTimer = $timeout(tick, 300);
      };

      // Feature 2: Test My Understanding (Execution-grounded, logic-focused, deduplicated)
      $scope.requestPredictOutput = function() {
        $scope.aiState.loading = true;
        $scope.aiState.error = null;
        $scope.aiState.predictSelectedOption = null;
        $scope.aiState.predictResultChecked = false;
        $scope.startPredictProgress();

        var activeFilename = getCurrentFilename();
        var selectedText = '';
        var lineNumber = null;

        // If user actively selected/highlighted text in the editor, pass that specific selection
        if (activeFilename && activeFilename.slice(-3) === '.py') {
          var rawSel = getSelectedEditorCode();
          if (rawSel && rawSel.trim().length > 0) {
            selectedText = rawSel.trim();
            try {
              if ($scope.ace && $scope.ace.editor) {
                var cursor = $scope.ace.editor.getCursorPosition();
                if (cursor) {
                  lineNumber = cursor.row + 1;
                }
              }
            } catch (e) {}
          }
        }

        var payload = {
          code: getMainProgramCode(),
          selection: selectedText || '',
          lineNumber: lineNumber,
          previousQuestions: $scope.aiState.askedQuestions || [],
          targetFilename: getMainFilename()
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/predict-output', payload)
          .then(function(res) {
            $scope.stopPredictProgress();
            if ($scope.aiState.predictProgress) {
              $scope.aiState.predictProgress.percent = 100;
              $scope.aiState.predictProgress.stageText = 'Questions ready!';
              $scope.aiState.predictProgress.step = 4;
            }

            $timeout(function() {
              $scope.aiState.loading = false;
              $scope.aiState.isThinkingQuestions = false;
              var batch = (res.data && Array.isArray(res.data.questions) && res.data.questions.length > 0)
                ? res.data.questions
                : (res.data ? [res.data] : []);

              // Ensure every question has uppercase correctOption
              batch.forEach(function(q) {
                if (q && q.correctOption) {
                  q.correctOption = q.correctOption.toString().trim().toUpperCase();
                }
              });

              $scope.aiState.predictQuestions = batch;
              $scope.aiState.predictQuestionIndex = 0;
              $scope.aiState.predictData = batch[0] || res.data;
              $scope.aiState.predictUserAnswers = {};
              $scope.aiState.predictSelectedOption = null;
              $scope.aiState.predictResultChecked = false;

              if (!$scope.aiState.askedQuestions) $scope.aiState.askedQuestions = [];
              batch.forEach(function(q) {
                if (q && q.question && $scope.aiState.askedQuestions.indexOf(q.question) === -1) {
                  $scope.aiState.askedQuestions.push(q.question);
                }
              });
            }, 300);
          })
          .catch(function(err) {
            $scope.stopPredictProgress();
            $scope.aiState.loading = false;
            $scope.aiState.isThinkingQuestions = false;
            $scope.aiState.error = (err.data && err.data.error) ? err.data.error : 'Failed to generate questions';
          });
      };

      $scope.selectPredictOption = function(optId) {
        var cleanOptId = (optId || '').toString().trim().toUpperCase();
        $scope.aiState.predictSelectedOption = cleanOptId;
        $scope.aiState.predictResultChecked = true;
        if (!$scope.aiState.predictUserAnswers) $scope.aiState.predictUserAnswers = {};
        var idx = $scope.aiState.predictQuestionIndex || 0;
        $scope.aiState.predictUserAnswers[idx] = {
          selectedOption: cleanOptId,
          checked: true
        };
      };

      $scope.nextPredictQuestion = function() {
        if (!$scope.aiState.predictQuestions || $scope.aiState.predictQuestions.length === 0) return;
        var nextIdx = ($scope.aiState.predictQuestionIndex || 0) + 1;
        if (nextIdx < $scope.aiState.predictQuestions.length) {
          $scope.aiState.predictQuestionIndex = nextIdx;
          $scope.aiState.predictData = $scope.aiState.predictQuestions[nextIdx];
          var savedAns = ($scope.aiState.predictUserAnswers && $scope.aiState.predictUserAnswers[nextIdx]);
          if (savedAns) {
            $scope.aiState.predictSelectedOption = savedAns.selectedOption;
            $scope.aiState.predictResultChecked = savedAns.checked;
          } else {
            $scope.aiState.predictSelectedOption = null;
            $scope.aiState.predictResultChecked = false;
          }
        }
      };

      $scope.prevPredictQuestion = function() {
        if (!$scope.aiState.predictQuestions || $scope.aiState.predictQuestions.length === 0) return;
        var prevIdx = ($scope.aiState.predictQuestionIndex || 0) - 1;
        if (prevIdx >= 0) {
          $scope.aiState.predictQuestionIndex = prevIdx;
          $scope.aiState.predictData = $scope.aiState.predictQuestions[prevIdx];
          var savedAns = ($scope.aiState.predictUserAnswers && $scope.aiState.predictUserAnswers[prevIdx]);
          if (savedAns) {
            $scope.aiState.predictSelectedOption = savedAns.selectedOption;
            $scope.aiState.predictResultChecked = savedAns.checked;
          } else {
            $scope.aiState.predictSelectedOption = null;
            $scope.aiState.predictResultChecked = false;
          }
        }
      };

      // Feature 3: Run & Explain (All Code - Runs through Mantra sandbox)
      $scope.requestRunAndExplainAll = function() {
        $scope.aiSessionUsage.explainUsed = true;
        $scope.aiSessionUsage.lastExplainMode = 'all';
        $scope.aiSessionUsage.lastExplainLine = null;
        $scope.aiState.loading = true;
        $scope.aiState.error = null;

        saveCurrentlyDisplayedContent();

        var payload = {
          code: getMainProgramCode(),
          output: '',
          variables: [],
          isSelection: false,
          targetFilename: getMainFilename(),
          files: getAllProjectFiles()
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/run-and-explain', payload)
          .then(function(res) {
            $scope.aiState.loading = false;
            $scope.aiState.explainData = res.data;
            $scope.aiState.explainMode = 'all';
            $scope.aiState.explainedLineNumber = null;
            if (res.data && res.data.stdout) {
              setOutput(res.data.stdout, false);
            }
          })
          .catch(function(err) {
            $scope.aiState.loading = false;
            $scope.aiState.error = (err.data && err.data.error) ? err.data.error : 'Failed to generate explanation';
          });
      };

      // Feature 3: Explain Selected Line (Runs code until included this line in Mantra)
      $scope.requestExplainSelectedLine = function() {
        var activeFilename = getCurrentFilename();
        if (activeFilename !== 'main.py' && activeFilename.slice(-3) !== '.py') {
          $scope.aiState.loading = false;
          $scope.aiState.error = 'Please open and select a line in main.py to explain.';
          return;
        }

        $scope.aiSessionUsage.explainUsed = true;
        $scope.aiState.loading = true;
        $scope.aiState.error = null;

        var selectedText = '';
        var lineNumber = null;

        try {
          if ($scope.ace && $scope.ace.editor) {
            selectedText = $scope.ace.editor.getSelectedText();
            var cursor = $scope.ace.editor.getCursorPosition();
            if (cursor && $scope.ace.editor.session) {
              lineNumber = cursor.row + 1;
              if (!selectedText || !selectedText.trim()) {
                selectedText = $scope.ace.editor.session.getLine(cursor.row);
              }
            }
          }
        } catch (e) {
          $log.warn('Could not read editor cursor/selection:', e);
        }

        if (!selectedText || !selectedText.trim()) {
          $scope.aiState.loading = false;
          $scope.aiState.error = 'Please place your cursor on a line or select code to explain.';
          return;
        }

        $scope.aiSessionUsage.lastExplainMode = 'line';
        $scope.aiSessionUsage.lastExplainLine = lineNumber;

        saveCurrentlyDisplayedContent();

        var payload = {
          code: getMainProgramCode(),
          output: $scope.output || '',
          variables: $scope.watchVariables || [],
          selection: selectedText.trim(),
          lineNumber: lineNumber,
          isSelection: true,
          targetFilename: getMainFilename(),
          files: getAllProjectFiles()
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/run-and-explain', payload)
          .then(function(res) {
            $scope.aiState.loading = false;
            $scope.aiState.explainData = res.data;
            $scope.aiState.explainMode = 'line';
            $scope.aiState.explainedLineNumber = lineNumber;
          })
          .catch(function(err) {
            $scope.aiState.loading = false;
            $scope.aiState.error = (err.data && err.data.error) ? err.data.error : 'Failed to explain line';
          });
      };

      // Legacy fallback
      $scope.requestRunAndExplain = function() {
        $scope.requestRunAndExplainAll();
      };

      // Auto-refresh Hints when code is executed if user previously used hints in session
      $scope.refreshAiHintsAfterRun = function() {
        $scope.aiSessionUsage.hintsUsed = true;
        $scope.aiSessionUsage.updatingHints = true;
        if ($scope.activeRightDrawerTab === 'ai' && $scope.aiState.mode === 'hints') {
          $scope.aiState.loading = true;
        }

        var existingOutput = $scope.output || '';
        var hasErr = $scope.hasTerminalExecutionError() || !!$scope.watchExecutionError || $scope.hasTerminalError();
        var errOutput = hasErr ? existingOutput : '';
        if (!errOutput && $scope.watchExecutionError) {
          errOutput = ($scope.watchExecutionError.type || 'Error') + ': ' + ($scope.watchExecutionError.message || 'Execution error');
        }

        var payload = {
          code: getMainProgramCode(),
          errorOutput: errOutput,
          runCompletedCleanly: !hasErr,
          useExistingOutput: true,
          forceRecheck: false,
          variables: $scope.watchVariables || [],
          targetFilename: getMainFilename(),
          files: getAllProjectFiles(),
          level: 3
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/hint-ladder', payload)
          .then(function(res) {
            $scope.aiSessionUsage.updatingHints = false;
            if ($scope.aiState.mode === 'hints') {
              $scope.aiState.loading = false;
            }
            if (res.data) {
              $scope.aiState.hintData = res.data;
            }
            $scope.$applyAsync();
          })
          .catch(function(err) {
            $scope.aiSessionUsage.updatingHints = false;
            if ($scope.aiState.mode === 'hints') {
              $scope.aiState.loading = false;
            }
            $log.warn('Auto-update hints failed:', err);
          });
      };

      // Auto-refresh Explanations when code is executed if user previously used explanations in session
      $scope.refreshAiExplainAfterRun = function() {
        $scope.aiSessionUsage.explainUsed = true;
        $scope.aiSessionUsage.updatingExplain = true;
        if ($scope.activeRightDrawerTab === 'ai' && $scope.aiState.mode === 'explain') {
          $scope.aiState.loading = true;
        }

        var isLineMode = ($scope.aiSessionUsage.lastExplainMode === 'line' && $scope.aiSessionUsage.lastExplainLine);
        var selectedText = '';
        var lineNum = null;

        if (isLineMode) {
          lineNum = $scope.aiSessionUsage.lastExplainLine;
          try {
            if ($scope.ace && $scope.ace.editor && $scope.ace.editor.session) {
              selectedText = $scope.ace.editor.session.getLine(lineNum - 1) || '';
            }
          } catch (e) {}
        }

        var payload = {
          code: getMainProgramCode(),
          output: $scope.output || '',
          variables: $scope.watchVariables || [],
          selection: selectedText,
          lineNumber: lineNum,
          isSelection: isLineMode,
          targetFilename: getMainFilename(),
          files: getAllProjectFiles()
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/run-and-explain', payload)
          .then(function(res) {
            $scope.aiSessionUsage.updatingExplain = false;
            if ($scope.aiState.mode === 'explain') {
              $scope.aiState.loading = false;
            }
            if (res.data) {
              $scope.aiState.explainData = res.data;
              $scope.aiState.explainMode = isLineMode ? 'line' : 'all';
              $scope.aiState.explainedLineNumber = lineNum;
            }
            $scope.$applyAsync();
          })
          .catch(function(err) {
            $scope.aiSessionUsage.updatingExplain = false;
            if ($scope.aiState.mode === 'explain') {
              $scope.aiState.loading = false;
            }
            $log.warn('Auto-update explain failed:', err);
          });
      };

      // Interactive Chat
      $scope.sendAiChat = function() {
        var msg = $scope.aiState.chatInput;
        if (!msg || !msg.trim() || $scope.aiState.loading) return;

        var clean = msg.trim().toLowerCase().replace(/[?!.]+$/, '');
        if (clean === 'ask me questions' || clean === 'ask me a question' || clean === 'ask questions' || clean === 'ask a question' || clean === 'test me' || clean === 'quiz me') {
          $scope.aiState.chatMessages.push({ role: 'user', content: msg });
          $scope.aiState.chatInput = '';
          $scope.setAiMode('predict');
          $scope.requestPredictOutput();
          return;
        }

        $scope.aiState.chatMessages.push({ role: 'user', content: msg });
        $scope.aiState.chatInput = '';
        $scope.aiState.loading = true;

        var payload = {
          code: getMainProgramCode(),
          errorOutput: $scope.output || '',
          history: $scope.aiState.chatMessages.slice(-6),
          message: msg,
          targetFilename: getMainFilename()
        };

        $http.post('/api/projects/' + $routeParams.projectId + '/ai/chat', payload)
          .then(function(res) {
            $scope.aiState.loading = false;
            $scope.aiState.chatMessages.push({ role: 'assistant', content: res.data.reply });
          })
          .catch(function(err) {
            $scope.aiState.loading = false;
            $scope.aiState.chatMessages.push({ role: 'assistant', content: 'Sorry, I encountered an issue: ' + ((err.data && err.data.error) ? err.data.error : 'Network error') });
          });
      };

      $scope.setActiveBottomTab = function(tab) {
        $scope.activeBottomTab = tab;
      };

      $scope.setWatchTypeFilter = function(filter) {
        $scope.watchTypeFilter = filter;
      };

      $scope.clearWatchVariables = function() {
        $scope.watchVariables = [];
        $scope.watchStatus = 'idle';
        $scope.watchExecutionError = null;
      };

      $scope.toggleExpandVar = function(v) {
        v.expanded = !v.expanded;
      };

      $scope.openDataFrameViewer = function(v) {
        $scope.selectedDataFrame = v;
      };

      $scope.closeDataFrameViewer = function() {
        $scope.selectedDataFrame = null;
      };

      $scope.trustHtml = function(html) {
        return $sce.trustAsHtml(html || '');
      };

      $scope.renderMarkdown = function(raw) {
        if (!raw || typeof raw !== 'string') {
          return $sce.trustAsHtml('');
        }
        var text = raw;
        var codeBlocks = [];

        // 1. Triple-backtick code blocks (```python ... ``` or ``` ... ```)
        text = text.replace(/```(?:[a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g, function(match, codeContent) {
          var placeholder = ':::CODEBLOCK' + codeBlocks.length + ':::';
          var safeCode = codeContent
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          codeBlocks.push('<pre style="background: #2d3436; color: #f5f6fa; padding: 8px 12px; border-radius: 4px; font-size: 11px; overflow-x: auto; margin: 8px 0; font-family: Consolas, Monaco, monospace; border: 1px solid #485460; line-height: 1.4;"><code>' + safeCode.trim() + '</code></pre>');
          return placeholder;
        });

        // 2. Escape HTML characters in normal text (do this BEFORE formatting tags)
        text = text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');

        // 3. Inline code (`code`)
        text = text.replace(/`([^`\n]+)`/g, function(match, code) {
          return '<code style="background: #edf2f7; color: #c0392b; padding: 1px 5px; border-radius: 3px; font-size: 11px; font-family: Consolas, Monaco, monospace; font-weight: 600;">' + code + '</code>';
        });

        // 4. Bold + Italic (***text***)
        text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');

        // 5. Bold (**text**)
        text = text.replace(/\*\*([^*]+)\*\*/g, '<strong style="color: #2c3e50; font-weight: 700;">$1</strong>');

        // 6. Bold with underscores (__text__) - only if word boundary
        text = text.replace(/\b__([^_]+)__\b/g, '<strong style="color: #2c3e50; font-weight: 700;">$1</strong>');

        // 7. Headers (###, ##, #)
        text = text.replace(/^###[ \t]+([^\n]+)/gm, '<div style="margin: 10px 0 4px 0; font-weight: bold; color: #2c3e50; font-size: 12px; border-bottom: 1px solid #eee; padding-bottom: 2px;">$1</div>');
        text = text.replace(/^##[ \t]+([^\n]+)/gm, '<div style="margin: 12px 0 5px 0; font-weight: bold; color: #2c3e50; font-size: 13px; border-bottom: 1px solid #ddd; padding-bottom: 3px;">$1</div>');
        text = text.replace(/^#[ \t]+([^\n]+)/gm, '<div style="margin: 14px 0 6px 0; font-weight: bold; color: #2c3e50; font-size: 14px;">$1</div>');

        // 8. Bullet lists (- item, * item, • item)
        text = text.replace(/^[ \t]*[-*•][ \t]+([^\n]+)/gm, '<div style="margin: 3px 0; padding-left: 14px; text-indent: -10px; line-height: 1.5;"><span style="color: #3498db; font-size: 13px; margin-right: 4px;">•</span>$1</div>');

        // 9. Numbered lists (1. item, 2. item)
        text = text.replace(/^[ \t]*(\d+)\.[ \t]+([^\n]+)/gm, '<div style="margin: 3px 0; padding-left: 16px; text-indent: -14px; line-height: 1.5;"><strong style="color: #2980b9;">$1.</strong> $2</div>');

        // 10. Indented code lines (e.g. 4 spaces followed by python statements)
        text = text.replace(/(?:^|\n)[ \t]{4,}(df[^\n]+|print\([^\n]+\)|[a-zA-Z_]\w*\s*=[^\n]+)/g, function(match, codeLine) {
          return '\n<pre style="background: #2d3436; color: #f5f6fa; padding: 6px 10px; border-radius: 4px; font-size: 11px; overflow-x: auto; margin: 4px 0; font-family: Consolas, Monaco, monospace; border: 1px solid #485460; line-height: 1.4;"><code>' + codeLine.trim() + '</code></pre>';
        });

        // 11. Restore all code blocks from placeholders
        var k;
        for (k = 0; k < codeBlocks.length; k++) {
          text = text.split(':::CODEBLOCK' + k + ':::').join(codeBlocks[k]);
        }

        // 12. Clean line breaks
        text = text.replace(/<\/div>\n+/g, '</div>');
        text = text.replace(/<\/pre>\n+/g, '</pre>');
        text = text.replace(/\n+<div/g, '<div');
        text = text.replace(/\n+<pre/g, '<pre');
        text = text.replace(/\n\n+/g, '<div style="height: 8px;"></div>');
        text = text.replace(/\n/g, '<br/>');

        return $sce.trustAsHtml(text);
      };

      $scope.getTypeBadgeClass = function(category, type) {
        switch (category) {
          case 'dataframe':
          case 'series':
            return 'label-success';
          case 'groupby':
            return 'label-cobo-purple';
          case 'dict':
            return 'label-cobo-purple';
          case 'list':
            return 'label-info';
          case 'primitive':
            return 'label-warning';
          case 'ndarray':
            return 'label-primary';
          default:
            return 'label-default';
        }
      };

      $scope.filterWatchVariable = function(v) {
        if (!v) {
          return false;
        }
        // Filter by category
        if ($scope.watchTypeFilter !== 'all') {
          if ($scope.watchTypeFilter === 'dataframe' && v.category !== 'dataframe' && v.category !== 'series') {
            return false;
          }
          if ($scope.watchTypeFilter === 'dict' && v.category !== 'dict') {
            return false;
          }
          if ($scope.watchTypeFilter === 'list' && v.category !== 'list') {
            return false;
          }
        }
        // Filter by text search
        if ($scope.watchFilterText && $scope.watchFilterText.trim().length > 0) {
          var query = $scope.watchFilterText.toLowerCase();
          var nameMatch = (v.name || '').toLowerCase().indexOf(query) !== -1;
          var typeMatch = (v.type || '').toLowerCase().indexOf(query) !== -1;
          var summaryMatch = (v.summary || '').toLowerCase().indexOf(query) !== -1;
          return nameMatch || typeMatch || summaryMatch;
        }
        return true;
      };

      // State for Live Interactive Debugging (line-by-line stepping & breakpoints)
      $scope.debugInteractiveState = {
        active: false,
        paused: false,
        line: null,
        file: null
      };

      $scope.activeBreakpoints = {}; // map of line numbers -> boolean
      $scope.activeBreakpointsList = [];

      var currentActiveMarkerId = null;

      $scope.updateActiveBreakpointsList = function() {
        $scope.activeBreakpointsList = Object.keys($scope.activeBreakpoints).map(Number).sort(function(a, b) { return a - b; });
      };

      $scope.getCurrentBreakpoints = function() {
        return Object.keys($scope.activeBreakpoints).map(Number).sort(function(a, b) { return a - b; });
      };

      $scope.toggleBreakpoint = function(line) {
        if (!line || line < 1) return;
        var row = line - 1;
        if ($scope.ace && $scope.ace.editor) {
          var session = $scope.ace.editor.getSession();
          if ($scope.activeBreakpoints[line]) {
            delete $scope.activeBreakpoints[line];
            session.clearBreakpoint(row);
            if ($scope.debugInteractiveState.active) {
              WebsocketSrv.sendData('clear ' + line + '\n');
            }
          } else {
            $scope.activeBreakpoints[line] = true;
            session.setBreakpoint(row, 'cobo-gutter-breakpoint');
            if ($scope.debugInteractiveState.active) {
              WebsocketSrv.sendData('break ' + line + '\n');
            }
          }
          $scope.updateActiveBreakpointsList();
          $scope.$applyAsync();
        }
      };

      $scope.clearAllBreakpoints = function() {
        if ($scope.ace && $scope.ace.editor) {
          var session = $scope.ace.editor.getSession();
          Object.keys($scope.activeBreakpoints).forEach(function(l) {
            session.clearBreakpoint(Number(l) - 1);
            if ($scope.debugInteractiveState.active) {
              WebsocketSrv.sendData('clear ' + l + '\n');
            }
          });
        }
        $scope.activeBreakpoints = {};
        $scope.updateActiveBreakpointsList();
        $scope.$applyAsync();
      };

      $scope.setActiveExecutionLine = function(line) {
        if (!$scope.ace || !$scope.ace.editor) return;
        var session = $scope.ace.editor.getSession();
        if (currentActiveMarkerId !== null) {
          session.removeMarker(currentActiveMarkerId);
          currentActiveMarkerId = null;
        }
        if (line && line > 0) {
          var row = line - 1;
          var Range = (window.ace && window.ace.require) ? window.ace.require('ace/range').Range : null;
          if (Range) {
            currentActiveMarkerId = session.addMarker(new Range(row, 0, row, 1), "cobo-debug-active-line", "fullLine");
          }
          $scope.ace.editor.scrollToLine(line, true, true, function() {});
        }
      };

      $scope.clearActiveExecutionLine = function() {
        if ($scope.ace && $scope.ace.editor && currentActiveMarkerId !== null) {
          $scope.ace.editor.getSession().removeMarker(currentActiveMarkerId);
          currentActiveMarkerId = null;
        }
      };

      $scope.debugStepOver = function() {
        if (!$scope.debugInteractiveState.active || !$scope.debugInteractiveState.paused) return;
        $scope.debugInteractiveState.paused = false;
        WebsocketSrv.sendData('next\n');
        $scope.$applyAsync();
      };

      $scope.debugStepInto = function() {
        if (!$scope.debugInteractiveState.active || !$scope.debugInteractiveState.paused) return;
        $scope.debugInteractiveState.paused = false;
        WebsocketSrv.sendData('step\n');
        $scope.$applyAsync();
      };

      $scope.debugContinue = function() {
        if (!$scope.debugInteractiveState.active || !$scope.debugInteractiveState.paused) return;
        $scope.debugInteractiveState.paused = false;
        WebsocketSrv.sendData('continue\n');
        $scope.$applyAsync();
      };

      $scope.debugStop = function() {
        $scope.debugInteractiveState.active = false;
        $scope.debugInteractiveState.paused = false;
        $scope.clearActiveExecutionLine();
        WebsocketSrv.sendData('quit\n');
        $scope.navBarClick('stop');
        $scope.$applyAsync();
      };

      var gutterListenerAttached = false;
      var setupAceGutterBreakpoints = function(editor) {
        if (!editor || gutterListenerAttached) return;
        gutterListenerAttached = true;

        editor.on("gutterclick", function(e) {
          var target = e.domEvent.target;
          if (!target || target.className.indexOf("ace_gutter-cell") === -1) return;
          if (e.clientX > 35 + target.getBoundingClientRect().left) return;

          var row = e.getDocumentPosition().row;
          var line = row + 1;
          $scope.toggleBreakpoint(line);
          e.stop();
        });
      };

      var handleDebugKeydown = function(e) {
        if (!$scope.debugInteractiveState.active || !$scope.debugInteractiveState.paused) return;

        if (e.keyCode === 119) { // F8
          e.preventDefault();
          $scope.debugContinue();
        } else if (e.keyCode === 121) { // F10
          e.preventDefault();
          $scope.debugStepOver();
        } else if (e.keyCode === 122) { // F11
          e.preventDefault();
          $scope.debugStepInto();
        } else if (e.keyCode === 116 && e.shiftKey) { // Shift+F5
          e.preventDefault();
          $scope.debugStop();
        }
      };
      window.addEventListener('keydown', handleDebugKeydown);
      $scope.$on('$destroy', function() {
        window.removeEventListener('keydown', handleDebugKeydown);
        var dynamicStyle = document.getElementById('cobo-dynamic-presentation-fonts');
        if (dynamicStyle && dynamicStyle.parentNode) {
          dynamicStyle.parentNode.removeChild(dynamicStyle);
        }
      });


      /**
       * Default settings of the editor
       */
      $scope.aceEditorSettings = {
        theme: 'eclipse',
        fontSize: '12px',
        handler: 'ace',
        tabSize: 4,
        invisibles: 'Hide',
        gutter: 'Show'
      };

      var aceKeyboardHandler; // default ace keyword handler


      /**
       * Object that provides functions used to help the user signin.
       * @type {{userIsAuthenticated: Function, signinPathWithRedirect: Function}}
       */
      $scope.signinSettings = {
        /**
         * Function that checks if the user is currently authenticated.
         * @return {*|Boolean} true if user is authenticated, otherwise false
         */
        userIsAuthenticated: function() {
          return UserSrv.isAuthenticated();
        },

        /**
         * Function that returns the URL string that that should be used to
         * load the Signin page and afterwards redirect back to the current project.
         * @return {string} the url for the signin with a 'redirect' query parameter
         */
        signinPathWithRedirect: function() {
          return '/signin?redirect=' + encodeURIComponent($location.url());
        }
      }


      /**
       * Enable or disable UI elements for actions.
       * @param compile {number} if 1, compile action will be set enabled
       * @param run {number} if 1, run action will be set enabled
       * @param test {number} if 1, test action will be set enabled
       * @param tool {number} if 1, tool action will be set enabled
       * @param submit {number} if 1, submit action will be set enabled
       */
      var setEnabledActions = function(compile, run, test, tool, submit) {
        $scope.disabledActions.compile = !(compile == 1);
        $scope.disabledActions.run = !(run == 1);
        $scope.disabledActions.test = !(test == 1);
        $scope.disabledActions.tool = !(tool == 1);
        $scope.disabledActions.submit = !(submit == 1);

        // trigger a digest because when the WebSocket closes, the buttons sometimes don't get enabled
        if(!$scope.$$phase) {
          $scope.$digest();
        }
      };


      /** Returns true if the user looking at the project in the ide is an owner of the project*/
      // TODO: deprecated as we replaced it with currentRoleIsOwner
      $scope.currentUserIsOwner = function() {
        return ProjectFactory.getProject().userRole === 'owner';
      }

      /** Returns true if the current role is that of project 'owner' */
      $scope.currentRoleIsOwner = function() {
        return ProjectFactory.getProject().userRole === 'owner';
      }

      /** Returns true if the current role is that of project 'ta' */
      $scope.currentRoleIsTA = function() {
        return ProjectFactory.getProject().userRole === 'ta';
      }

      /** Returns true if the current role is staff ('owner' or 'ta') */
      $scope.currentRoleIsStaff = function() {
        var r = ProjectFactory.getProject().userRole;
        return r === 'owner' || r === 'ta';
      }

      /** Returns true if the current role is that of project 'user' */
      $scope.currentRoleIsUser = function() {
        return ProjectFactory.getProject().userRole === 'user';
      }

      /** Returns true if the current role is that of project 'submission' */
      $scope.currentRoleIsSubmission = function() {
        return ProjectFactory.getProject().userRole === 'submission';
      }

      /** Returns true if the current role is that of project 'userproject' */
      $scope.currentRoleIsUserProject = function() {
        return ProjectFactory.getProject().userRole === 'userproject';
      }

      /**
       * Opens modal to clone the current project (for Owners and TAs).
       */
      $scope.openCloneProjectModal = function() {
        if (!$scope.currentRoleIsStaff()) return;

        var prjName = ProjectFactory.getProject().name || ('Project ' + $routeParams.projectId);
        var cloneModalInstanceCtrl = ['$scope', '$uibModalInstance', '$http', function($modalScope, $uibModalInstance, $http) {
          $modalScope.sourceProjectName = prjName;
          $modalScope.cloneData = {
            projectname: prjName + ' (Copy)'
          };
          $modalScope.cloning = false;
          $modalScope.cloneError = '';

          $modalScope.ok = function() {
            if (!$modalScope.cloneData.projectname || !$modalScope.cloneData.projectname.trim() || $modalScope.cloning) {
              return;
            }
            $modalScope.cloning = true;
            $modalScope.cloneError = '';

            $http.post('/api/projects/' + $routeParams.projectId + '/clone', {
              projectname: $modalScope.cloneData.projectname.trim()
            }).success(function(res) {
              $modalScope.cloning = false;
              $uibModalInstance.close(res);
            }).error(function(err) {
              $modalScope.cloning = false;
              $modalScope.cloneError = (err && err.message) ? err.message : 'Failed to clone project.';
            });
          };

          $modalScope.cancel = function() {
            $uibModalInstance.dismiss('cancel');
          };
        }];

        var modalInstance = $uibModal.open({
          templateUrl: 'CloneProjectModalContent.html',
          controller: cloneModalInstanceCtrl
        });

        modalInstance.result.then(function(res) {
          if (res && res.id) {
            $location.path('/projects/' + res.id + '/summary');
          }
        });
      };


      /**
       * Function that broadcasts messages when an element in the NavBar is clicked by the user.
       * @param {string} aClickId the clickId that tells the code which element the user clicked
       */
      $scope.navBarClick = function (aClickId) {

        $log.debug('NavBarClick with id: ' + aClickId);

        switch (aClickId) {
          case ('add_file'):
            var req = IdeMsgService.msgNewNodeRequest('file');
            $rootScope.$broadcast(req.msg, req.data);
            break;
          case ('add_folder'):
            var req = IdeMsgService.msgNewNodeRequest('folder');
            $rootScope.$broadcast(req.msg, req.data);
            break;
          case ('rename_node'):
            var req = IdeMsgService.msgRenameNodeRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('remove_node'):
            var req = IdeMsgService.msgRemoveNodeRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('save_project'):
            var req = IdeMsgService.msgSaveProjectRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('hide_file'):
            var req = IdeMsgService.msgHideNodeRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('show_share_project'):
            var req = IdeMsgService.msgShowShareProjectModalRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('clone_project'):
            $scope.openCloneProjectModal();
            break;
          case ('show_editor_settings'):
            var req = IdeMsgService.msgShowEditorSettingsRequest($scope.aceEditorSettings);
            $rootScope.$broadcast(req.msg, req.data);
            break;
          case ('show_output_as_text'):
            var req = IdeMsgService.msgShowOutputAsText();
            $rootScope.$broadcast(req.msg);
            break;
          case ('compile'):
            if(!($scope.disabledActions.compile)) {
              var req = IdeMsgService.msgCompileRequest();
              $rootScope.$broadcast(req.msg);
            }
            break;
          case ('compileDynamic'):
            if(!($scope.disabledActions.compile)) {
              var req = IdeMsgService.msgCompileRequest();
              $rootScope.$broadcast(req.msg);

              ideState.actionAllowsForStopping = true;
            }
            break;
          case ('debug'):
          case ('debugInteractive'):
          case ('debugWatch'):
            if(!($scope.disabledActions.compile)) {
              $log.debug('Debugging requested');
              ideState.actionAllowsForStopping = true;
              $scope.expandWatchPanel();
              var bpList = $scope.getCurrentBreakpoints();
              compileProject(false, false, true, bpList);
              $scope.ace.editor.focus();
            }
            break;
          case ('toggleWatchPanel'):
            $scope.toggleWatchPanel();
            break;
          case ('toggleAiTutor'):
            $scope.openAiTutor();
            break;
          case ('compile_clean'):
            if(!($scope.disabledActions.compile)) {
              var req = IdeMsgService.msgCompileCleanRequest();
              $rootScope.$broadcast(req.msg);
            }
            break;
          case ('run'):
            if(!($scope.disabledActions.run)) {
              var req = IdeMsgService.msgRunRequest();
              $rootScope.$broadcast(req.msg);

              ideState.actionAllowsForStopping = true;
            }
            break;
          case ('stop'):
            var req = IdeMsgService.msgStopRequest();
            $rootScope.$broadcast(req.msg);
            break;
          case ('test'):
            if(!($scope.disabledActions.test)) {
              var req = IdeMsgService.msgTestRequest();
              $rootScope.$broadcast(req.msg);
            }
            break;
          case ('tool'):
            if(!($scope.disabledActions.tool)) {
              var req = IdeMsgService.msgToolRequest();
              $rootScope.$broadcast(req.msg);
            }
            break;
          case ('submit'):
            if(!($scope.disabledActions.submit)) {
              var req = IdeMsgService.msgSubmitRequest();
              $rootScope.$broadcast(req.msg);
            }
            break;
          case ('toggle_presentation_mode'):
            $scope.togglePresentationMode();
            break;
          case ('toggle_student_preview'):
            $scope.togglePreviewStudent();
            break;
          case ('toggle_presentation_readonly'):
            $scope.togglePresentationReadOnly();
            break;
        }
      };


      /**
       * Function to update the session displayed by the ace editor
       * when there's a request to display a different file from the one current displayed
       */
      $scope.$on(IdeMsgService.msgDisplayFileRequest().msg, function (aEvent, aMsgData) {

        if ($scope.ace.currentNodeId !== -1) {
          // if the value is !== -1, then some tab is already open
          // thus, we need to store the session related the current tab before loading the session for the requested tab
          ProjectFactory.getNode($scope.ace.currentNodeId).session = $scope.ace.editor.getSession();

          // update the content
          ProjectFactory.getNode($scope.ace.currentNodeId).content = $scope.ace.editor.getSession().getValue();
        }


        // restore the session (if one had been persisted before)
        if (ProjectFactory.getNode(aMsgData.nodeId).session !== undefined && ProjectFactory.getNode(aMsgData.nodeId).session !== null) {
          $scope.ace.editor.setSession(ProjectFactory.getNode(aMsgData.nodeId).session);
        }
        else {
          // get the file
          var lNode = ProjectFactory.getNode(aMsgData.nodeId);

          // get the content of the node
          var lFileContent = lNode.content;

          // the mode that should be used in this session
          var lAceMode = 'ace/mode/text';

          // get the file type
          var lFileType = lNode.filename.split('.').pop();

          switch (lFileType) {
            case 'e':
              lAceMode = 'ace/mode/eiffel';
              break;
            case 'ecf':
              lAceMode = 'ace/mode/xml';
              break;
            case ('java'):
              lAceMode = 'ace/mode/java';
              break;
            case ('html'):
              lAceMode = 'ace/mode/html';
              break;
            case ('htm'):
              lAceMode = 'ace/mode/html';
              break;
            case ('py'):
              lAceMode = 'ace/mode/python';
              break;
            case ('c'):
              lAceMode = 'ace/mode/c_cpp';
              break;
            case ('h'):
              lAceMode = 'ace/mode/c_cpp';
              break;
            case ('cpp'):
              lAceMode = 'ace/mode/c_cpp';
              break;
            case ('hs'):
              lAceMode = 'ace/mode/haskell';
              break;
            case ('json'):
              lAceMode = 'ace/mode/json';
              break;
            default:
              lAceMode = 'ace/mode/text';
          }

          // create a new session, set the context and the mode
          $scope.ace.editor.setSession(ace.createEditSession(lFileContent, lAceMode));

          // set the aceKeyboardHandler to the default 'ace'
          aceKeyboardHandler= $scope.ace.editor.getKeyboardHandler()

          // setting the tabsize for haskell to be 8 (requested by Andreas)
          if(lAceMode === 'ace/mode/haskell') {
            $scope.ace.editor.getSession().setTabSize(8);
          } else {
            $scope.ace.editor.getSession().setTabSize(4);
          }

          // enable ACE autocompletion and snippets
          var snippetManager = ace.require("ace/snippets").snippetManager;
          var config = ace.require("ace/config");

          ace.config.loadModule('ace/ext/language_tools', function () {
            $scope.ace.editor.setOptions({
              enableBasicAutocompletion: true,
              enableSnippets: true,
              enableLiveAutocompletion: false
            })
          });

          if (lAceMode=='ace/mode/eiffel') {
            // update Eiffel snippets
            ace.config.loadModule("ace/snippets/eiffel", function(m) {
              if (m) {
                snippetManager.files.eiffel = m;

                m.snippetText = 'snippet feature modifier\n	feature {${1:CLASS}} -- ${2:comment}  \n';
                m.snippets = snippetManager.parseSnippetFile(m.snippetText);

                // add the Eiffel snippets (snippet objects defined in IdeSnippetsSrv)
                for (var i=0; i<IdeSnippetsSrv.getEiffelSnippet().length;i++) {
                  m.snippets.push(IdeSnippetsSrv.getEiffelSnippet()[i]);
                }
                snippetManager.register(m.snippets, m.scope);
              }
            });
          }

          // Note: this relates to static files only (only they have a isContentSet property and a url for now)
          if(lNode.url && !lNode.isContentSet) {
            $http
              .get(lNode.url)
              .success(function(result) {

                $log.debug('Got HTTP response for content of the file');

                // we store the content so the next time we don't need to load it from the server
                ProjectFactory.getNode(aMsgData.nodeId).content = result;
                ProjectFactory.getNode(aMsgData.nodeId).isContentSet = true;

                $scope.ace.editor.getSession().setValue(result);

              })
              .error(function(err) {
                $log.debug(err);
              });

          }
        }


        // if the currently displayed nodeId indicates that we're displaying a static file, we need to make the editor read-only
        if(typeof(aMsgData.nodeId) === 'string' && aMsgData.nodeId.charAt(0) === 's') {
          $scope.ace.editor.setReadOnly(true);
        }
        else {
          // otherwise the user is allowed to edit the file
          $scope.ace.editor.setReadOnly(false);
        }


        // update the information about which node is currently displayed in the editor
        $scope.ace.currentNodeId = aMsgData.nodeId;


        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /**
       * When users resize the IDE layout using the Kendo-Splitter,
       * we send a message because the Ace edtior needs to update it's layout.
       */
      $scope.splitterResizeEvent = function() {
        var req = IdeMsgService.msgEditorResizeRequest();
        $rootScope.$broadcast(req.msg);
        ['#ideMiddleHorizontalSplitter', '#ideLeftVerticalSplitter', '#ideTreeEditorSplitter'].forEach(function(sel) {
          var elem = document.querySelector(sel);
          if (elem && window.jQuery && window.jQuery(elem).data('kendoSplitter')) {
            window.jQuery(elem).data('kendoSplitter').resize();
          }
        });
      };

      // Ensure nested splitters resize properly on window resize
      angular.element($window).on('resize', function() {
        $scope.splitterResizeEvent();
      });

      $timeout(function() {
        $scope.splitterResizeEvent();
      }, 500);


      /**
       * Triggers a resize of the editor.
       * This can be necessary e.g. when the user changed the layout using the draggable splitters.
       */
      $scope.$on(IdeMsgService.msgEditorResizeRequest().msg, function () {
        $scope.ace.editor.resize();
      });


      $scope.$on(IdeMsgService.msgSaveProjectRequest().msg, function () {
        $log.debug('Save request received');

        //  we need to store the current content first
        saveCurrentlyDisplayedContent();

        // send the entire project to the server
        ProjectFactory
          .saveProjectToServer()
          .then(
            function(result) {
              setOutput('<span style="color: green;">Changes successfully saved.</span>', true);

              // the success message should disappear after some time
              $timeout(
                function(){setOutput('This will display the output.', false)},
                2500
              );
            },
            function(reason) {
              setOutput('<span style="color: red">' +
                'WARNING: Unable to save your changes.<br><br>' +
                "What now: maybe you're currently not logged in.<br>" +
                'Open a new browser tab for codeboard.lifetau.cc, login, and then come back to this tab and try to save your changes.<br>' +
                '</span>', true);
            }
          );

        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles the event that editor settings show be shown. */
      $scope.$on(IdeMsgService.msgShowEditorSettingsRequest().msg, function (aEvent, aMsgData) {



        /** The controller for the modal */
        var editorSettingsModalInstanceCtrl =  ['$rootScope','$scope', '$uibModalInstance', function ($rootScope, $scope, $uibModalInstance) {

          var lastEditorSettings = angular.copy(aMsgData.settings) ;

          $scope.editorSettings = angular.copy(aMsgData.settings);

          $scope.ok = function () {
            var req = IdeMsgService.msgEditorSettingsChanged($scope.editorSettings);
            $rootScope.$broadcast(req.msg, req.data);
            $uibModalInstance.close();
          };

          $scope.preview = function () {
            var req = IdeMsgService.msgEditorSettingsChanged($scope.editorSettings);
            $rootScope.$broadcast(req.msg, req.data);
          };

          $scope.cancel = function () {
            //$scope.aceEditorSettings = lastEditorSettings;
            var req = IdeMsgService.msgEditorSettingsChanged(lastEditorSettings);
            $rootScope.$broadcast(req.msg, req.data);
            $uibModalInstance.dismiss();
          };
        }];



        /** Function to open the modal where the user must confirm the loading of the project */
        var openModal = function(closeAction, dismissAction) {

          var modalInstance = $uibModal.open({
            templateUrl: 'ideEditorSettingsModal.html',
            controller: editorSettingsModalInstanceCtrl
          });


          modalInstance.result.then(
            function () {
              // the user clicked ok
              $log.debug('User confirmed changes to editor settings.');
              // run the closeAction function if it's defined
              if (closeAction) {
                closeAction();
              }
            },
            function () {
              // the user canceled
              $log.debug('User canceled changes to editor settings.');
              // run the dissmissAction if it's defined
              if (dismissAction) {
                dismissAction();
              }
            });
        };

        // call the function to open the modal (we don't give it any function for dismiss)
        openModal(function() {}, function() {});
      });


      /** Handles the event that changed the editor options. aMsgData has the selected settings for the editor */
      $scope.$on(IdeMsgService.msgEditorSettingsChanged().msg, function (aEvent, aMsgData) {

        $scope.aceEditorSettings = aMsgData.settings;
        if ($scope.aceEditorSettings.handler!="ace") {
          $scope.ace.editor.setKeyboardHandler('ace/keyboard/' + $scope.aceEditorSettings.handler);
        }
        else {
          $scope.ace.editor.setKeyboardHandler(aceKeyboardHandler);
        }

        //console.log('You changed the editor');
        $scope.ace.editor.setTheme('ace/theme/' + $scope.aceEditorSettings.theme);

        $scope.ace.editor.setFontSize($scope.aceEditorSettings.fontSize);
        $scope.ace.editor.getSession().setTabSize($scope.aceEditorSettings.tabSize);
        if ($scope.aceEditorSettings.invisibles==='Show') {
          $scope.ace.editor.setShowInvisibles(true);
        }
        else {
          $scope.ace.editor.setShowInvisibles(false);
        }
        if ($scope.aceEditorSettings.gutter==='Show') {
          $scope.ace.editor.renderer.setShowGutter(true);
        }
        else {
          $scope.ace.editor.renderer.setShowGutter(false)
        }
      });


      /** Handles the event that output should be rendered as HTML or not. */
      $scope.$on(IdeMsgService.msgShowOutputAsText().msg, function() {
        $scope.uiSettings.showOutputAsText = !($scope.uiSettings.showOutputAsText);
      });


      /** Handles a "compileReqeusted" event */
      $scope.$on(IdeMsgService.msgCompileRequest().msg, function () {
        $log.debug('Compile request received');
        compileProject(false);
        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles a "cleanCompileRequest" event */
      $scope.$on(IdeMsgService.msgCompileCleanRequest().msg, function () {
        $log.debug('Clean-compile request received');
        compileProject(true);
        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles a "runRequest" event */
      $scope.$on(IdeMsgService.msgRunRequest().msg, function () {
        $log.debug('Run request received');
        runProject();
      });


      $scope.$on(IdeMsgService.msgStopRequest().msg, function () {
        $log.debug('Stop request received');

        stopAction();
      });


      /** Handles a "testRequested" event */
      $scope.$on(IdeMsgService.msgTestRequest().msg, function () {
        $log.debug('Test request received');
        testProject();
        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles a "toolRequested" event */
      $scope.$on(IdeMsgService.msgToolRequest().msg, function () {
        $log.debug('Tool request received');
        toolAction();
        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles a "submitRequest" event */
      $scope.$on(IdeMsgService.msgSubmitRequest().msg, function () {
        $log.debug('Submit request received');


        if(UserSrv.isAuthenticated() || ProjectFactory.getProject().hasLtiData) {
          // the user is authenticated or the project is using LTI, thus a submission is
          // likely to be forwarded to an LTI tool consumer
          // so we simply submit
          submitProject();
        }
        else {

          // open a modal to ask if the user really wants to make an anonymous submission

          /** The controller for the modal */
          var anonymousSubissionModalInstanceCtrl =  ['$scope', '$uibModalInstance', function ($scope, $uibModalInstance) {

            $scope.ok = function () {
              $uibModalInstance.close();
            };

            $scope.cancel = function () {
              $uibModalInstance.dismiss();
            };
          }];

          /** Function to open the modal where the user must confirm the loading of the project */
          var openModal = function(closeAction, dismissAction) {

            var modalInstance = $uibModal.open({
              templateUrl: 'ideConfirmAnonymousSubmissionModal.html',
              controller: anonymousSubissionModalInstanceCtrl
            });

            modalInstance.result.then(
              function () {
                // the user clicked ok
                $log.debug('User confirmed submit anonymously.');
                // run the closeAction function if it's defined
                if (closeAction) {
                  closeAction();
                }
              },
              function () {
                // the user canceled
                $log.debug('User canceled anonymous submission.');
                // run the dissmissAction if it's defined
                if (dismissAction) {
                  dismissAction();
                }
              });
          };

          // call the function to open the modal (we don't give it any function for dismiss)
          openModal(submitProject);
        }

        // set the focus on the editor so user can start typing right away
        $scope.ace.editor.focus();
      });


      /** Handles request to show or hide the editor */
      $scope.$on(IdeMsgService.msgDisplayEditorRequest().msg, function (aEvent, aMsgData) {
        if (aMsgData.displayEditor) {
          $scope.ace.isVisible = true;
        }
        else {
          $scope.ace.isVisible = false;
        }
      });


      /**
       * Listens for confirmation that a node was removed.
       * If a node was removed that's currently shown in the editor we must no longer try to
       * persist it's ace session (in fact, that would throw an exception). This function
       * handles this case.
       */
      $scope.$on(IdeMsgService.msgRemoveNodeConfirmation().msg, function (aEvent, aMsgData) {
        if($scope.ace.currentNodeId === aMsgData.uniqueId) {

          // the ace was currently showing the node that was deleted
          // thus, we'll not try to save the ace session when switching to another file.
          $scope.ace.currentNodeId = -1;
        }
      });


      $scope.$on(IdeMsgService.msgStoppableActionAvailable().msg, function() {

        $log.debug('Event received: Stoppable action available');

        $scope.hiddenActions.compileDynamic = true;
        $scope.hiddenActions.run = true;
        $scope.hiddenActions.stop = false;
      });


      $scope.$on(IdeMsgService.msgStoppableActionGone().msg, function() {

        $log.debug('Event received: Stoppable action gone');

        // reset the state of hidden buttons to default
        $scope.hiddenActions.compileDynamic = false;
        $scope.hiddenActions.run = false;
        $scope.hiddenActions.stop = true;

        // reset that a stoppable action is available
        ideState.actionAllowsForStopping = false;
      });


      /**
       * Handles an request event for processing the URI query string "?view=...".
       */
      $scope.$on(IdeMsgService.msgProcessViewQueryStringRequest().msg, function () {
        // we want to call the processViewQueryString function but only once we're sure Angular is done rendering the HTML page
        // because only at that time is the ACE editor ready to open any files
        // To achieve this, we use a $timeout as describe here: http://tech.endeepak.com/blog/2014/05/03/waiting-for-angularjs-digest-cycle/
        $timeout(function(){
          processViewQueryString();
        });
      });


      /**
       * Returns false if a language doesn't need compilation
       * but can be run directly.
       * @return {boolean}
       */
      $scope.isCompilationNeeded = function() {

        var _dynamicLanguages = ['Python', 'Python-UnitTest'];
        var _compilationIsNeeded = true;

        if(_dynamicLanguages.indexOf(ProjectFactory.getProject().language) !== -1) {
          _compilationIsNeeded = false;
        }

        // $log.debug('Project uses langguage that needs compilation: ' + result);
        return _compilationIsNeeded;
      };


      /**
       * Returns true if a language supports testing with some testing framework.
       * @return {boolean}
       */
      $scope.isTestSupported = function() {

        var _testingProjects = ['Haskell-HSpec', 'Java-JUnit', 'Python-UnitTest'];
        var _testIsSupported = false;

        if(_testingProjects.indexOf(ProjectFactory.getProject().language) !== -1) {
          _testIsSupported = true;
        }

        // $log.debug('Project uses testing framework: ' + result);
        return _testIsSupported;
      };


      /**
       * Returns true if a language supports testing with some testing framework.
       * @return {boolean}
       */
      $scope.isToolSupported = function() {

        var _toolProjects = ['Infer-Java'];
        var _toolIsSupported = false;

        if(_toolProjects.indexOf(ProjectFactory.getProject().language) !== -1) {
          _toolIsSupported = true;
        }

        // $log.debug('Project uses testing framework: ' + result);
        return _toolIsSupported;
      };


      /**
       * Returns true if the language of the current project is Eiffel.
       * @return {boolean}
       */
      $scope.isEiffelLanguageCompatible = function() {
        //console.log("Language "+ProjectFactory.getProject().language);
        return ProjectFactory.getProject().language ==='Eiffel';
      };


      /**
       * Function to send the input of a user to her program.
       * @param {string} aUserInput the input to send to the program
       * @param {string} aElementIdToSetFocus a DOM element id; the element wit that id will get focus after the sending
       */
      $scope.sendUserInputClick = function(aUserInput, aElementIdToSetFocus) {
        // append a newline to the userInput. Otherwise, the users program won't continue execution but
        // wait for the user to hit the enter key

        if (!(aUserInput)) {
          // aUserInput might be undefined if the ng-model never gets instanciated because the user doesn't enter
          // any value
          WebsocketSrv.sendData('\n');
        }
        else {
          WebsocketSrv.sendData(aUserInput + '\n');
        }

        // Note: doing the DOM manipulation in the controller is not "the Angular way"
        // However, we would need 2 more directives otherwise (one for enter-click, one for send-button click)
        // About element selection see: http://mlen.io/angular-js/get-element-by-id.html
        var domElem = angular.element(document.querySelector('#' + aElementIdToSetFocus));
        if(domElem) {
          domElem.focus();
        }
      };


      /** Below list all one-time invocations for functions which should run whenever the controller is loaded from scratch.*/

      // invoke function to check if the user has a saved version of this project
      loadUserProject();
    }]);


app.controller('TreeCtrl', ['$scope', '$rootScope', '$log', 'ProjectFactory', 'IdeMsgService',
  function ($scope, $rootScope, $log, ProjectFactory, IdeMsgService) {

  $scope.projectNodes = ProjectFactory.getProject().files;


  /**
   * Adds a new file to the project model (which feeds the tree view)
   */
  $scope.addFile = function () {
    var req = IdeMsgService.msgNewNodeRequest('file');
    $rootScope.$broadcast(req.msg, req.data);
  };


  /**
   * Adds a new folder to the project model (which feeds the tree view)
   */
  $scope.addFolder = function () {
    var req = IdeMsgService.msgNewNodeRequest('folder');
    $rootScope.$broadcast(req.msg, req.data);
  };


  /**
   * Broadcasts a msg that a node was selected (only if selected node is not a folder).
   */
  $scope.nodeClick = function () {
    var lSelectedNode = ProjectFactory.getNode($scope.mytree.currentNode.uniqueId);

    // ignore the click if the selected node is a folder
    if (lSelectedNode != null && !lSelectedNode.isFolder) {
      var req = IdeMsgService.msgDisplayFileRequest(lSelectedNode.uniqueId);
      $rootScope.$broadcast(req.msg, req.data);
    }
  };


  /**
   * Listen for an event to rename a node. The currently selected node will be renamed.
   */
  $scope.$on(IdeMsgService.msgRenameNodeRequest().msg, function(aEvent) {

    // if the node to rename is the root node, we prevent it
    if($scope.mytree.currentNode.uniqueId === 0) {
      alert("The root folder can't be renamed.");
    }
    else {
      // get the file name and file type
      var lNodeId = $scope.mytree.currentNode.uniqueId;
      var lNodeName = ProjectFactory.getNode(lNodeId).filename;
      var lNodeType = ProjectFactory.getNode(lNodeId).isFolder ? 'folder' : 'file';

      var req = IdeMsgService.msgDisplayRenameNodeModalRequest(lNodeId, lNodeName, lNodeType);
      $rootScope.$broadcast(req.msg, req.data);
    }

  });


  /**
   * Listens for the event when the user has provided a new name for the node that should be renamed.
   */
  $scope.$on(IdeMsgService.msgRenameNodeNameAvailable().msg, function (aEvent, aMsgData) {


    ProjectFactory.renameNode(aMsgData.nodeId, aMsgData.nodeName);

    //$scope.projectNodes = ProjectFactory.getProject().files;

    // need to broadcast a ReloadTreeFromProjectFactory msg
    $rootScope.$broadcast(IdeMsgService.msgReloadTreeFromProjectFactory().msg);

  });


  /**
   * Listens for an event to remove a node. The currently selected node will be removed.
   */
  $scope.$on(IdeMsgService.msgRemoveNodeRequest().msg, function(aEvent) {

    // if the node to delete is the root node, we prevent it
    if($scope.mytree.currentNode.uniqueId === 0) {
      alert("The root folder can't be deleted.");
    }
    else {

      // get the file name
      var filename = ProjectFactory.getNode($scope.mytree.currentNode.uniqueId).filename;
      var type = ProjectFactory.getNode($scope.mytree.currentNode.uniqueId).isFolder ? 'folder' : 'file';

      var confirmMsg = "Do you really want to delete " + type + " '" + filename + "'?";
      var confirmMsg = ProjectFactory.getNode($scope.mytree.currentNode.uniqueId).isFolder ? confirmMsg + "\n\nNote: when deleting a folder, make sure it's empty." : confirmMsg;

      // ask the user to confirm deletion.
      var _userConfirmed = confirm(confirmMsg);
      if(_userConfirmed) {
        var lSelectedNodeUId = $scope.mytree.currentNode.uniqueId;
        ProjectFactory.removeNode(lSelectedNodeUId, false);

        // Note: we need to select a new node; that's gonna be the root node
        // set the root node to be selected
        ProjectFactory.getNode(0).selected = 'selected';
        // set the root node as the current node
        $scope.mytree.currentNode = ProjectFactory.getNode(0);

        // broadcast a message about which node was removed; e.g. tabs belonging to this node need to be closed
        var req = IdeMsgService.msgRemoveNodeConfirmation(lSelectedNodeUId);
        $rootScope.$broadcast(req.msg, req.data);
      }
    }
  });


  /**
   * Listens for the event when the user has provided a name for the new node that should be added.
   */
  $scope.$on(IdeMsgService.msgNewNodeNameAvailable().msg, function (aEvent, aMsgData) {

    var lSelectedNodeUId = $scope.mytree.currentNode.uniqueId;

    switch (aMsgData.nodeType) {
      case('file'):
        ProjectFactory.addFile(lSelectedNodeUId, aMsgData.nodeName);
        break;
      case('folder'):
        ProjectFactory.addFolder(lSelectedNodeUId, aMsgData.nodeName);
        break;
    }
  });


  /**
   * Listens for the event that the tree should update.
   * Such an update is needed if the ProjectFactory changes the 'files' array (e.g.
   * when loading a user's version of a project) after the 'files' array was already
   * assigned to $scope.projectNodes
   */
  $scope.$on(IdeMsgService.msgReloadTreeFromProjectFactory().msg, function(aEvent) {

    // update the scope to reference the new version of the project
    $scope.projectNodes = ProjectFactory.getProject().files;
  });


  /**
   * Helper function to recursively filter out hidden files for Student Preview.
   */
  var filterHiddenNodes = function (nodeList) {
    var filtered = [];
    for (var i = 0; i < nodeList.length; i++) {
      var node = nodeList[i];
      if (!node.isHidden) {
        var copy = angular.copy(node);
        if (copy.children && copy.children.length > 0) {
          copy.children = filterHiddenNodes(copy.children);
        }
        filtered.push(copy);
      }
    }
    return filtered;
  };

  /**
   * Listens for the Student Preview toggle event to filter or restore hidden files.
   */
  $scope.$on('teaching:studentPreviewChanged', function (event, isPreview) {
    var prj = ProjectFactory.getProject();
    if (prj && prj.files) {
      if (isPreview) {
        $scope.projectNodes = filterHiddenNodes(prj.files);
      } else {
        $scope.projectNodes = prj.files;
      }
    }
  });


  /**
   * Listens for the event that node should be hidden.
   * If received the currently selected node will be hidden or unhidden, depending on its current status.
   */
  $scope.$on(IdeMsgService.msgHideNodeRequest().msg, function () {
    $log.debug('Hide_node request received');


    var lSelectedNodeUId = $scope.mytree.currentNode.uniqueId;

    if(lSelectedNodeUId > 0) {
      $log.debug('Node is hidden: ' + ProjectFactory.getNode(lSelectedNodeUId).isHidden);
      ProjectFactory.setNodeHidden(ProjectFactory.getNode(lSelectedNodeUId));
      $log.debug('Node is hidden: ' + ProjectFactory.getNode(lSelectedNodeUId).isHidden);
    }
    else {
      alert("The root folder can't be hidden.");
    }


  });


  // TODO: it should be save to remove this because we now always have a node selected
  /**
   * Listens for an event that a new node should be added;
   * If currently no node is selected, this will select the root node.
   */
  //$scope.$on(IdeMsgService.msgNewNodeRequest().msg, function (aEvent, aMsgData) {
  //
  //  // check if there's no node selected currently
  //  if($scope.mytree.currentNode === undefined) {
  //
  //    // set the root node to be selected
  //    ProjectFactory.getNode(0).selected = 'selected';
  //    // set the root node as the current node
  //    $scope.mytree.currentNode = ProjectFactory.getNode(0);
  //  }
  //});
}]);


app.controller('TabCtrl', ['$scope', '$rootScope', '$log', '$uibModal', 'ProjectFactory', 'IdeMsgService',
  function ($scope, $rootScope, $log, $uibModal, ProjectFactory, IdeMsgService) {

  $scope.tabs = [];

  /**
   * Function to set a particular tab as active and set all other tabs inactive.
   * @param aArrayIndex the index of the tab to set active
   */
  var makeTabActive = function (aArrayIndex) {

    for (var i = 0; i < $scope.tabs.length; i++) {
      $scope.tabs[i].isActive = i === aArrayIndex;
    }
  };


  /**
   * Function to check if a tab already exists for a specific node.
   * @param {number} aNodeId the uniqueId of the node
   * @return {number} returns -1 if no tab exists yet, otherwise the array index of the tab
   */
  var doesTabAlreadyExist = function (aNodeId) {
    for (var i = 0; i < $scope.tabs.length; i++) {
      if ($scope.tabs[i].nodeIndex === aNodeId) {
        return i;
      }
    }
    return -1;
  };


  /**
   * Function that is called when a tab is clicked on by the user.
   * @param {number} aArrayIndex the array index (it's a property of a tab) of the tab that was clicked on
   */
  $scope.selectClick = function (aArrayIndex) {

    var req = IdeMsgService.msgDisplayFileRequest($scope.tabs[aArrayIndex].nodeIndex);
    $rootScope.$broadcast(req.msg, req.data);
  };

  /**
   * Removes a tab from the array
   * @param aArrayIndex the array index at which position the tab is stored
   */
  $scope.closeClick = function (aArrayIndex) {
    $log.debug('Close-tab clicked; array-index:' + aArrayIndex);

    // all tabs are to the right of the tab to-be-deleted need to update their arrayIndex position
    for (var i = aArrayIndex + 1; i < $scope.tabs.length; i++) {
      $scope.tabs[i].arrayIndex = $scope.tabs[i].arrayIndex - 1;
    }

    // if the tab to be closed was active, pick a neighboring tab be active
    if ($scope.tabs[aArrayIndex].isActive) {

      // need to handle different cases:
      if ($scope.tabs.length === 1) {
        // the tab to-be-removed is the only tab; after closing there are not tabs open
        // signal that the editor should be hidden
        var req = IdeMsgService.msgDisplayEditorRequest(false);
        $rootScope.$broadcast(req.msg, req.data);
      }
      else if (aArrayIndex === 0) {
        // other tabs exist and the tab to-be-removed is the left-most; so we activate this neighbor to the right
        var req = IdeMsgService.msgDisplayFileRequest($scope.tabs[aArrayIndex + 1].nodeIndex)
        $rootScope.$broadcast(req.msg, req.data);
      }
      else {
        // other tabs exist and the tab to-be-removed has neighboring tabs to the left; we select the left neighbor
        var req = IdeMsgService.msgDisplayFileRequest($scope.tabs[aArrayIndex - 1].nodeIndex);
        $rootScope.$broadcast(req.msg, req.data);
      }
    }

    // remove the tab
    $scope.tabs.splice(aArrayIndex, 1);
  };


  $scope.$on(IdeMsgService.msgDisplayFileRequest().msg, function (aEvent, aMsgData) {

    // if no tab is displayed yet, send a message that the editor shall be displayed
    if ($scope.tabs.length === 0) {
      var req = IdeMsgService.msgDisplayEditorRequest(true);
      $rootScope.$broadcast(req.msg, req.data);
    }

    // check if the requested file already has an opened tab
    var k = doesTabAlreadyExist(aMsgData.nodeId);

    if (k === -1) {
      // there's no tab for the request file yet, so we create one

      // get the node for which a tab should be added
      var lRequestedNode = ProjectFactory.getNode(aMsgData.nodeId);

      // push a new tab to the list of tabs
      $scope.tabs.push(
        {
          name: lRequestedNode.filename,
          title: lRequestedNode.path + '/' + lRequestedNode.filename,
          nodeIndex: aMsgData.nodeId,
          arrayIndex: $scope.tabs.length,
          isActive: false
        });

      //make the new tab active (this call will also make the previous active tab inactive)
      makeTabActive($scope.tabs.length - 1);
    }
    else {
      // there's already a tab opened for the request file
      // so we simply activate that tab
      makeTabActive(k);
    }
  });


  /**
   * Listens for the event when the user has provided a new name for the node that should be renamed.
   * This event handler then changes the name of the open tab (if one exists).
   */
  $scope.$on(IdeMsgService.msgRenameNodeNameAvailable().msg, function (aEvent, aMsgData) {

    // if a tab for the node-to-be-renamed is open, get its id
    var tabId = doesTabAlreadyExist(aMsgData.nodeId);

    if(tabId !== -1) {
      $scope.tabs[tabId].name = aMsgData.nodeName;
    }
  });


  /**
   * Listen for a confirmation that a node was removed. If a tab for that node is open
   * we need to close it.
   * TODO: if remove is a folder, close all children
   */
  $scope.$on(IdeMsgService.msgRemoveNodeConfirmation().msg, function (aEvent, aMsgData) {

    // if a tab for the node-to-be-removed is open, get its id
    var tabId = doesTabAlreadyExist(aMsgData.uniqueId);

    if(tabId !== -1) {
      $scope.closeClick(tabId);
    }
  });


  /** Handles the event that the Modal for "Share Project" should show be shown. */
  $scope.$on(IdeMsgService.msgShowShareProjectModalRequest().msg, function (aEvent, aMsgData) {

    // need a reference to the tabs which is accessible inside the modal; $scope.tabs won't work because the modal has it's own scope.
    var tabs = $scope.tabs;

    /** The controller for the modal */
    var shareProjectModalInstanceCtrl =  ['$rootScope','$scope', '$location', '$uibModalInstance', function ($rootScope, $scope, $location, $uibModalInstance) {

      /** Function returns the full Url but with all query strings removed, i.e. after the '?' */
      var getAbsUrlWithoutQueryString = function getAbsUrlWithoutQueryString () {
        var result = $location.absUrl();
        var queryStartIndex = result.indexOf('?');

        if (queryStartIndex >= 0) {
          result = result.substr(0, queryStartIndex);
        }

        return result;
      }


      // data-binding for the from that shows the Share-Url and a checkbox
      // Note: we use getAbsUrlWithoutQueryString because the user might have open e.g. /projects/11?view=2.1
      // Now if were to simply use $location.absUrl, then we would append another ?view=x.x onto the existing one, giving us /project/11?view=2.1?view=x.x
      // To avoid this, we get the Url without the query string.
      $scope.form = {
        inputText: getAbsUrlWithoutQueryString(),
        inputCheckbox: false
      };

      /** Append or remove the "?view=..." query string */
      $scope.checkboxChanged = function () {

        // we always show the default, absolute Url
        $scope.form.inputText = getAbsUrlWithoutQueryString();

        // append the view query string if the checkbox is selected
        if ($scope.form.inputCheckbox) {

          // by default the view query string is empty
          var viewQueryString = ''

          // if tabs are open, we append to the veiw query string
          if (tabs.length > 0) {

            // the key of the query string
            viewQueryString += '?view='
            // calculates the values of the query string
            for (var i = 0; i < tabs.length; i++) {

              // get the nodeId and if the node is active or not
              viewQueryString += tabs[i].nodeIndex + '.' + (tabs[i].isActive ? '1' : '0');

              // add the separator "-", as in 2.1-3.0-4.0 (except after the last tab)
              viewQueryString += (i < tabs.length - 1) ? '-' : '';
            }
          }

          // append the calculated view query string
          $scope.form.inputText += viewQueryString;
        }
      };


      $scope.closeModal = function () {
        $uibModalInstance.close();
      };
    }];


    // call the function to open the modal (we ignore the modalInstance returned by this call as we don't need to access any data from the modal)
    $uibModal.open({
        templateUrl: 'ideShareProjectModal.html',
        controller: shareProjectModalInstanceCtrl
      });

  });

}]);


app.controller('LibraryCtrl', ['$scope', '$rootScope', '$http', 'ProjectFactory', 'IdeMsgService', function($scope, $rootScope, $http, ProjectFactory, IdeMsgService){

  // the currently selected file (the ng-model)
  $scope.file = {};

  // all the library files
  $scope.files = [];


  // fetch the list of files from the server
  var init = function() {

    $http
      .get('staticfiles/eiffelfiles.json')
      .success(function(result) {

        $scope.files = result;

      })
      .error(function(err) {
        console.log(err);
      })

  }();


  $scope.showFile = function() {
    var req = IdeMsgService.msgDisplayFileRequest($scope.file.selected.index);
    $rootScope.$broadcast(req.msg, req.data);

    $scope.file = {};

  }

  $scope.foo = function() {
    alert('Click');
  }


//  $scope.isEiffelLanguageCompatible = function() {
//    //console.log("Language "+ProjectFactory.getProject().language);
//    return ProjectFactory.getProject().language ==='Eiffel';
//  }

  /** Array that will have information about static files (i.e. the eiffelfiles.json file) */
  //var staticFiles = [];

  /** fetch the information about the static files */
  $scope.fetchStaticFiles = function() {
    $http
      .get('staticfiles/eiffelfiles.json')
      .success(function(result) {
        ProjectFactory.getProject().staticFiles = result;
      })
      .error(function(err) {

      })
  }();

}]);


app.controller('IdeFooterStatusBarCtrl', ['$scope', '$routeParams', 'UserSrv', 'ProjectFactory', function($scope, $routeParams, UserSrv, ProjectFactory){

  /* Returns the username of the current user or '#anonymous' if user is not logged in */
  $scope.getUsername = function() {

    var _msg = 'User: ';

    if (UserSrv.isAuthenticated()) {
      _msg += UserSrv.getUsername();
    }
    else {
      _msg += '#anonymous (<a href="' + $scope.signinSettings.signinPathWithRedirect() + '">sign in</a> to save your progress)';
    }

    return _msg;
  };


  /* Returns a string that details the current user's role */
  $scope.getRole = function() {
    if ($scope.currentRoleIsOwner()) {
      return 'Project owner';
    }
    else if ($scope.currentRoleIsTA()) {
      return 'Teaching Assistant';
    }
    else if ($scope.currentRoleIsUser()) {
      return 'Project user';
    }
    else if ($scope.currentRoleIsSubmission()) {
      var _submissionRole = 'Inspection of a submission';

      // we check we now the name of the user we're inspecting; if yes, we use the name as part of the role description
      if(ProjectFactory.getProject().userBeingInspected) {
        _submissionRole = 'Inspecting submission from user "' +  ProjectFactory.getProject().userBeingInspected + '"';
      }
      return _submissionRole;
    }
    else if ($scope.currentRoleIsUserProject()) {
      var _userProjectRole = "Inspection of a user's project";

      // we check if the url has parameter ?username=xxx; if yes, we use the name as part of the role description
      if(ProjectFactory.getProject().userBeingInspected) {
        _userProjectRole = 'Inspecting user-project from user "' +  ProjectFactory.getProject().userBeingInspected + '"';
      }
      return _userProjectRole;
    }
  }

  /** Returns 'true' is the project is using Lti for the submission */
  $scope.isUsingLti = function() {
    return ProjectFactory.getProject().hasLtiData;
  }

}]);
