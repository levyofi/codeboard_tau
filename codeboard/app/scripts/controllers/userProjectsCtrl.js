'use strict';

angular.module('codeboardApp')
  .controller('UserProjectsCtrl', ['$scope', '$rootScope', '$routeParams', '$http', '$location', '$route', '$upload', '$uibModal', 'UserSrv',
    function ($scope, $rootScope, $routeParams, $http, $location, $route, $upload, $uibModal, UserSrv) {

    /* Object that stores all the data of the user */
    $scope.user = {};

    /* Object that stores info about all the projects own by the user */
    $scope.ownerSet = [];

    /* Object that stores info about all the projects where the user is a TA */
    $scope.taSet = [];

    /* Object that stores info about all the projects used by the user */
    $scope.userSet = [];

    /* Parameter that is true if the user is watching her own page, otherwise false; use to display buttons */
    $scope.currentUserIsSelf = false;

    /* Tabs, view mode, and search/filter state */
    $scope.activeTab = 'owned';
    $scope.hasInitializedTab = false;
    $scope.viewMode = 'table';
    $scope.projectSearchQuery = '';
    $scope.privacyFilter = 'all';
    $scope.cloneSuccessBanner = null;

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

    $scope.setActiveTab = function(tab) {
      $scope.activeTab = tab;
    };

    $scope.getActiveTabTitle = function() {
      if ($scope.activeTab === 'ta') return "TA'd Projects";
      if ($scope.activeTab === 'used') return 'Used Projects';
      return 'Owned Projects';
    };

    $scope.getActiveList = function() {
      if ($scope.activeTab === 'ta') return $scope.taSet || [];
      if ($scope.activeTab === 'used') return $scope.userSet || [];
      return $scope.ownerSet || [];
    };

    $scope.getFilteredProjects = function() {
      var list = $scope.getActiveList();
      if (!list || list.length === 0) return [];

      var q = ($scope.projectSearchQuery || '').trim().toLowerCase();
      var priv = $scope.privacyFilter || 'all';

      return list.filter(function(prj) {
        if (priv === 'private' && !prj.isPrivate) return false;
        if (priv === 'public' && prj.isPrivate) return false;

        if (!q) return true;

        var idMatch = String(prj.id || '').indexOf(q) !== -1;
        var nameMatch = (prj.projectname || '').toLowerCase().indexOf(q) !== -1;
        var langMatch = (prj.language || '').toLowerCase().indexOf(q) !== -1;
        var descMatch = (prj.description || '').toLowerCase().indexOf(q) !== -1;
        var ownerMatch = (prj.ownerSet || []).some(function(o) {
          return (o.username || '').toLowerCase().indexOf(q) !== -1;
        });

        return idMatch || nameMatch || langMatch || descMatch || ownerMatch;
      });
    };

    /**
     * Function runs when the controller is loaded the first time.
     * Gets the user and user's project data from the server.
     */
    $scope.init = function(preferredTab) {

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

          $scope.ownerSet = (data.ownerSet || []).slice().sort(function(a, b) { return b.id - a.id; });

          $scope.taSet = (data.taSet || []).slice().sort(function(a, b) { return b.id - a.id; });

          $scope.userSet = (data.userSet || []).slice().sort(function(a, b) { return b.id - a.id; });

          $scope.currentUserIsSelf = Boolean(data.isSelf || (UserSrv.isAuthenticated() && data.username === UserSrv.getUsername()));
          var srvCanManage = (typeof UserSrv.canManageRoles === 'function') ? UserSrv.canManageRoles() : false;
          $scope.canManageRoles = Boolean(srvCanManage || ($scope.currentUserIsSelf && $scope.taSet.length > 0));

          if (preferredTab) {
            $scope.activeTab = preferredTab;
            $scope.hasInitializedTab = true;
          } else if (!$scope.hasInitializedTab) {
            if ($scope.ownerSet.length > 0) {
              $scope.activeTab = 'owned';
            } else if ($scope.currentUserIsSelf && $scope.taSet.length > 0) {
              $scope.activeTab = 'ta';
            } else if ($scope.userSet.length > 0) {
              $scope.activeTab = 'used';
            } else {
              $scope.activeTab = 'owned';
            }
            $scope.hasInitializedTab = true;
          }
        })
        .error(function(err, status) {
          if (status === 401 || status === 403) {
            $location.path('/401').replace();
          } else {
            $location.path('/404').replace();
          }
        });
    };

    $scope.$on('userLoggedIn', function() {
      if ($scope.user && $scope.user.username) {
        $scope.currentUserIsSelf = Boolean($scope.currentUserIsSelf || (UserSrv.isAuthenticated() && $scope.user.username === UserSrv.getUsername()));
        var srvCanManage = (typeof UserSrv.canManageRoles === 'function') ? UserSrv.canManageRoles() : false;
        $scope.canManageRoles = Boolean(srvCanManage || ($scope.currentUserIsSelf && ($scope.ownerSet.length > 0 || $scope.taSet.length > 0)));
      }
    });

    // Load initial data
    $scope.init();

    /**
     * Opens modal to clone a project (for Owners and TAs)
     */
    $scope.openCloneModal = function(prj) {
      var cloneModalInstanceCtrl = ['$scope', '$uibModalInstance', '$http', function($modalScope, $uibModalInstance, $http) {
        $modalScope.sourceProjectName = prj.projectname;
        $modalScope.cloneData = {
          projectname: prj.projectname + ' (Copy)'
        };
        $modalScope.cloning = false;
        $modalScope.cloneError = '';

        $modalScope.ok = function() {
          if (!$modalScope.cloneData.projectname || !$modalScope.cloneData.projectname.trim() || $modalScope.cloning) {
            return;
          }
          $modalScope.cloning = true;
          $modalScope.cloneError = '';

          $http.post('/api/projects/' + prj.id + '/clone', {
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
        // Show the clone banner and refresh the user's projects list
        if (res && res.id) {
          $scope.cloneSuccessBanner = {
            id: res.id,
            projectname: res.projectname
          };
        }
        $scope.init('owned');
      });
    };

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
