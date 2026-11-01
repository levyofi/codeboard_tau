/**
 * Controller for the Assign Roles & Permissions page.
 * Manages Owner, TA, and Student roles with user search and project bulk assignment.
 */

'use strict';

angular.module('codeboardApp')
  .controller('assignRolesCtrl', ['$scope', '$http', function($scope, $http) {

    $scope.userSearchQuery = '';
    $scope.userSearchResults = [];
    $scope.selectedUser = null;

    $scope.projects = [];
    $scope.projectFilterQuery = '';
    $scope.roleFilter = 'all'; // 'all', 'ta', 'not_ta', 'owner'
    $scope.selectAllChecked = false;

    $scope.loadingUsers = false;
    $scope.loadingProjects = false;
    $scope.savingRole = false;
    $scope.alert = null;

    var showAlert = function(type, message) {
      $scope.alert = { type: type, message: message };
    };

    $scope.dismissAlert = function() {
      $scope.alert = null;
    };

    /**
     * Search users by username or email.
     */
    $scope.searchUsers = function() {
      if (!$scope.userSearchQuery || $scope.userSearchQuery.trim().length < 2) {
        $scope.userSearchResults = [];
        return;
      }

      $scope.loadingUsers = true;
      $http.get('/api/roles/users', { params: { q: $scope.userSearchQuery.trim() } })
        .success(function(data) {
          $scope.loadingUsers = false;
          $scope.userSearchResults = data.users || [];
        })
        .error(function() {
          $scope.loadingUsers = false;
          showAlert('danger', 'Error searching for users.');
        });
    };

    /**
     * Select a user and load all projects with their role status.
     */
    $scope.selectUser = function(user) {
      $scope.selectedUser = user;
      $scope.alert = null;
      $scope.selectAllChecked = false;
      $scope.loadProjects();
    };

    /**
     * Load all projects and role status for the selected user.
     */
    $scope.loadProjects = function() {
      if (!$scope.selectedUser) return;

      $scope.loadingProjects = true;
      $http.get('/api/roles/projects', { params: { userId: $scope.selectedUser.id } })
        .success(function(data) {
          $scope.loadingProjects = false;
          $scope.projects = (data.projects || []).map(function(p) {
            p.selected = false;
            return p;
          });
          if ($scope.projects.length === 0) {
            showAlert('info', 'No projects found. You can only manage roles on projects where you are a Teaching Assistant (TA) or Course Instructor (Owner).');
          }
        })
        .error(function() {
          $scope.loadingProjects = false;
          showAlert('danger', 'Error loading projects.');
        });
    };

    /**
     * Solution 1: Toggle Instructor TA Auto-Assignment.
     * When enabled, this user is automatically a TA for all current and future projects of the instructor.
     */
    $scope.toggleInstructorTa = function() {
      if (!$scope.selectedUser) return;

      var newState = $scope.selectedUser.isInstructorTa;
      $http.post('/api/roles/instructorta', {
        taId: $scope.selectedUser.id,
        enable: newState
      })
      .success(function(data) {
        showAlert('success', data.message);
        // Refresh project list to reflect updated roles
        $scope.loadProjects();
      })
      .error(function() {
        // Revert toggle on error
        $scope.selectedUser.isInstructorTa = !newState;
        showAlert('danger', 'Failed to update auto-assignment setting.');
      });
    };

    /**
     * Assign or remove TA role for a single project.
     */
    $scope.setProjectRole = function(project, role) {
      if (!$scope.selectedUser || project.isOwner) return;

      $scope.savingRole = true;
      $http.post('/api/roles/assign', {
        userId: $scope.selectedUser.id,
        projectIds: [project.id],
        role: role
      })
      .success(function() {
        $scope.savingRole = false;
        project.role = role;
        project.isDirectTa = (role === 'ta');
        showAlert('success', 'Updated project "' + project.projectname + '" to ' + (role === 'ta' ? 'TA' : 'Student') + '.');
      })
      .error(function(data) {
        $scope.savingRole = false;
        var msg = (data && data.msg) ? data.msg : 'Failed to update project role.';
        showAlert('danger', msg);
      });
    };

    /**
     * Batch assign or remove TA role for all checked projects.
     */
    $scope.batchAssignRole = function(role) {
      if (!$scope.selectedUser) return;

      var selectedProjects = $scope.getFilteredProjects().filter(function(p) {
        return p.selected && !p.isOwner;
      });

      if (selectedProjects.length === 0) {
        showAlert('warning', 'Please select at least one project that you do not own.');
        return;
      }

      var projectIds = selectedProjects.map(function(p) { return p.id; });

      $scope.savingRole = true;
      $http.post('/api/roles/assign', {
        userId: $scope.selectedUser.id,
        projectIds: projectIds,
        role: role
      })
      .success(function(data) {
        $scope.savingRole = false;
        selectedProjects.forEach(function(p) {
          p.role = role;
          p.isDirectTa = (role === 'ta');
          p.selected = false;
        });
        $scope.selectAllChecked = false;
        showAlert('success', 'Successfully updated ' + data.count + ' project(s) to ' + (role === 'ta' ? 'TA' : 'Student') + '.');
      })
      .error(function(data) {
        $scope.savingRole = false;
        var msg = (data && data.msg) ? data.msg : 'Error updating selected projects.';
        showAlert('danger', msg);
      });
    };

    /**
     * Filter projects by search text and role filter.
     */
    $scope.getFilteredProjects = function() {
      return $scope.projects.filter(function(p) {
        // Text filter
        if ($scope.projectFilterQuery) {
          var query = $scope.projectFilterQuery.toLowerCase();
          var matchName = p.projectname && p.projectname.toLowerCase().indexOf(query) !== -1;
          var matchId = p.id && p.id.toString().indexOf(query) !== -1;
          var matchLang = p.language && p.language.toLowerCase().indexOf(query) !== -1;
          if (!matchName && !matchId && !matchLang) return false;
        }

        // Role tab filter
        if ($scope.roleFilter === 'ta') {
          return p.role === 'ta';
        } else if ($scope.roleFilter === 'not_ta') {
          return p.role !== 'ta' && !p.isOwner;
        } else if ($scope.roleFilter === 'owner') {
          return p.isOwner;
        }

        return true;
      });
    };

    /**
     * Toggle "Select All" checkbox for all currently filtered projects.
     */
    $scope.toggleSelectAll = function() {
      var filtered = $scope.getFilteredProjects();
      filtered.forEach(function(p) {
        if (!p.isOwner) {
          p.selected = $scope.selectAllChecked;
        }
      });
    };

    /**
     * Count projects by role for badges.
     */
    $scope.getRoleCount = function(role) {
      if (role === 'all') return $scope.projects.length;
      if (role === 'ta') return $scope.projects.filter(function(p) { return p.role === 'ta'; }).length;
      if (role === 'not_ta') return $scope.projects.filter(function(p) { return p.role !== 'ta' && !p.isOwner; }).length;
      if (role === 'owner') return $scope.projects.filter(function(p) { return p.isOwner; }).length;
      return 0;
    };

    // Auto-focus user search on load
    angular.element(document).ready(function() {
      var searchInput = document.getElementById('userSearchInput');
      if (searchInput) searchInput.focus();
    });

  }]);
