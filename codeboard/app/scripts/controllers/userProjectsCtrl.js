'use strict';

angular.module('codeboardApp')
  .controller('UserProjectsCtrl', ['$scope', '$rootScope', '$routeParams', '$http', '$location', '$route', '$upload', 'UserSrv',
    function ($scope, $rootScope, $routeParams, $http, $location, $route, $upload, UserSrv) {

    /* Object that stores all the data of the user */
    $scope.user = {};

    /* Object that stores info about all the projects own by the user */
    $scope.ownerSet = {};

    /* Object that stores info about all the projects used by the user */
    $scope.userSet = {};

    /* Parameter that is true if the user is watching her own page, otherwise false; use to display buttons */
    $scope.currentUserIsSelf = false;

    /* Import section state */
    $scope.showImportSection = false;
    $scope.importOptions = {
      overwrite: true
    };
    $scope.importState = {
      uploading: false,
      selectedFile: null,
      selectedFileName: '',
      selectedFileSize: '',
      successMessage: '',
      errorMessage: '',
      results: []
    };

    /**
     * Function runs when the controller is loaded the first time.
     * Gets the user and user's project data from the server.
     */
    $scope.init = function() {

      $http.get('/api/users/' + $routeParams.username + '/projects')
        .success(function(data) {

          $scope.user = {
            // id
            username: data.username,
            name: data.name,
            email: data.emailPublic,
            url: data.url,
            location: data.location,
            institution: data.institution,
            imageUrl: data.imageUrl
          };

          $scope.ownerSet = data.ownerSet;

          $scope.userSet = data.userSet;

          $scope.currentUserIsSelf = (UserSrv.isAuthenticated() && data.username === UserSrv.getUsername());
          $scope.canManageRoles = UserSrv.canManageRoles();
        })
        .error(function(err) {
          // there was an error, most likely we didn't find the user, so we redirect to the 404
          $location.path('/404').replace();
        });
    };

    // Load initial data
    $scope.init();

    /**
     * Step 1: User chooses a zip file from their computer
     */
    $scope.onZipFileChosen = function($files) {
      if (!$files || $files.length === 0) {
        return;
      }

      var file = $files[0];
      $scope.importState.selectedFile = file;
      $scope.importState.selectedFileName = file.name;
      var sizeKb = Math.round(file.size / 1024);
      $scope.importState.selectedFileSize = (sizeKb > 1024) ? (sizeKb / 1024).toFixed(1) + ' MB' : sizeKb + ' KB';
      $scope.importState.successMessage = '';
      $scope.importState.errorMessage = '';
      $scope.importState.results = [];
    };

    /**
     * Deselect the chosen file
     */
    $scope.clearSelectedFile = function() {
      $scope.importState.selectedFile = null;
      $scope.importState.selectedFileName = '';
      $scope.importState.selectedFileSize = '';
    };

    /**
     * Step 2: User clicks the Import button to upload and process the chosen file
     */
    $scope.startImport = function() {
      if (!$scope.importState.selectedFile || $scope.importState.uploading) {
        return;
      }

      $scope.importState.uploading = true;
      $scope.importState.successMessage = '';
      $scope.importState.errorMessage = '';
      $scope.importState.results = [];

      $upload.upload({
        url: '/api/users/' + $routeParams.username + '/import/zip?overwrite=' + ($scope.importOptions.overwrite ? 'true' : 'false'),
        method: 'POST',
        data: {
          overwrite: $scope.importOptions.overwrite
        },
        file: $scope.importState.selectedFile
      }).success(function(data) {
        $scope.importState.uploading = false;
        $scope.importState.successMessage = 'Successfully processed ' + data.total + ' projects (' + data.createdOrUpdated + ' created/updated).';
        $scope.importState.results = data.results || [];
        $scope.clearSelectedFile();
        // Refresh project list to immediately show the imported projects
        $scope.init();
      }).error(function(err, status) {
        $scope.importState.uploading = false;
        if (status === 0 || status === 504) {
          $scope.importState.errorMessage = 'The import took longer than expected and may be finishing in the background. Please refresh the page in a moment to see your imported projects.';
          $scope.init();
        } else {
          $scope.importState.errorMessage = (err && err.message) ? err.message : 'Error uploading or importing zip file.';
        }
      });
    };

  }]);
