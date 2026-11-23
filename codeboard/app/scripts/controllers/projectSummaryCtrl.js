'use strict';

/**
 * Created by haches on 14.11.2014.
 *
 * Controller for the summary page of a project.
 *
 */

angular.module('codeboardApp')
  .controller('ProjectSummaryCtrl', ['$scope', '$http', '$log', '$routeParams', '$location', '$uibModal', 'projectSummaryData', 'UserSrv',
    function($scope, $http, $log, $routeParams, $location, $uibModal, projectSummaryData, UserSrv) {

      $scope.prj = projectSummaryData;

      /**
       * Checks if the current user is an owner of the project for which the summary is displayed.
       * @return true if the current user is a) authenticated and b) an owner of the project
       */
      $scope.isCurrentUserProjectOwner = function() {
        return UserSrv.isAuthenticated() && projectSummaryData.ownerSet.some(
            function(element, index, array) {
              return element.username === UserSrv.getUsername();
            }
          );
      };

      /**
       * Checks if the current user is teaching staff (Owner or TA).
       */
      $scope.isCurrentUserProjectStaff = function() {
        if (!UserSrv.isAuthenticated()) return false;
        if (projectSummaryData.isStaff) return true;
        return $scope.isCurrentUserProjectOwner();
      };

      /**
       * Opens modal to clone the current project (for Owners and TAs).
       */
      $scope.openCloneModal = function() {
        var cloneModalInstanceCtrl = ['$scope', '$uibModalInstance', '$http', function($modalScope, $uibModalInstance, $http) {
          $modalScope.sourceProjectName = $scope.prj.projectname;
          $modalScope.cloneData = {
            projectname: $scope.prj.projectname + ' (Copy)'
          };
          $modalScope.cloning = false;
          $modalScope.cloneError = '';

          $modalScope.ok = function() {
            if (!$modalScope.cloneData.projectname || !$modalScope.cloneData.projectname.trim() || $modalScope.cloning) {
              return;
            }
            $modalScope.cloning = true;
            $modalScope.cloneError = '';

            $http.post('/api/projects/' + $scope.prj.id + '/clone', {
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

    }]);
