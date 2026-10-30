'use strict';

/**
 * Created by haches on May 06 2015.
 * Angular controller for the password reset page.
 */

angular.module('codeboardApp')
  .controller('PasswordResetCtrl', ['$scope', '$rootScope', '$http', '$location', '$routeParams',
    function ($scope, $rootScope, $http, $location, $routeParams) {

      // the form's data for requesting reset
      $scope.formData = {};

      // form data for setting new password
      $scope.newPasswordData = {};

      // form submission states
      $scope.submitted = false;
      $scope.isUnderSubmission = false;
      $scope.passwordMismatch = false;
      $scope.passwordResetSuccess = false;

      // check if a token was provided in the route, query string, or window.location
      function extractToken() {
        if ($routeParams && $routeParams.token) {
          return $routeParams.token;
        }
        if ($location.search && $location.search().token) {
          return $location.search().token;
        }
        if (typeof window !== 'undefined' && window.location) {
          if (window.location.search) {
            var match = window.location.search.match(/[?&]token=([^&;]+)/);
            if (match && match[1]) {
              return decodeURIComponent(match[1]);
            }
          }
          var pathParts = window.location.pathname.split('/');
          for (var i = 0; i < pathParts.length; i++) {
            if (pathParts[i].toLowerCase() === 'passwordreset' && pathParts[i + 1]) {
              return pathParts[i + 1];
            }
          }
        }
        return null;
      }

      var token = extractToken();
      $scope.token = token;
      $scope.hasToken = !!token;
      $scope.tokenChecking = !!token;
      $scope.tokenValid = false;
      $scope.tokenError = false;
      $scope.tokenErrorMessage = '';
      $scope.resetUsername = '';

      // Pre-fill email if passed in query string (e.g. from failed login link)
      var emailParam = ($routeParams && $routeParams.email) || ($location.search && $location.search().email);
      if (!emailParam && typeof window !== 'undefined' && window.location && window.location.search) {
        var emailMatch = window.location.search.match(/[?&]email=([^&;]+)/);
        if (emailMatch && emailMatch[1]) {
          emailParam = decodeURIComponent(emailMatch[1]);
        }
      }
      if (emailParam) {
        $scope.formData.email = emailParam;
      }

      // object that's used to dynamically show/hide error and success information in the request form
      $scope.server = {
        resetSuccess: false,
        errorUnknownFailure: false,
        errorEmailUnknown: false
      };

      // If a token is present, verify it on load
      if ($scope.hasToken) {
        $http.get('/api/passwordReset/' + encodeURIComponent(token))
          .success(function (data) {
            $scope.tokenChecking = false;
            $scope.tokenValid = true;
            $scope.resetUsername = data.username;
          })
          .error(function (data) {
            $scope.tokenChecking = false;
            $scope.tokenValid = false;
            $scope.tokenError = true;
            $scope.tokenErrorMessage = (data && data.msg) ? data.msg : 'This password reset link is invalid or has expired.';
          });
      }

      /**
       * Sends the password reset request to the server.
       * @param {Object} formData the data from the form (has property 'email')
       */
      $scope.resetPassword = function (formData) {
        $scope.submitted = true;
        $scope.isUnderSubmission = true;

        $scope.server.resetSuccess = false;
        $scope.server.errorEmailUnknown = false;
        $scope.server.errorUnknownFailure = false;

        var payload = {
          email: formData.email
        };

        $http.put('/api/passwordreset', payload)
          .success(function (data) {
            $scope.server.resetSuccess = true;
            $scope.isUnderSubmission = false;
          })
          .error(function (data, status) {
            $scope.isUnderSubmission = false;
            if (status === 403) {
              $scope.server.errorEmailUnknown = true;
            } else {
              $scope.server.errorUnknownFailure = true;
            }
          });
      };

      /**
       * Sets a new password using the verified reset token.
       * @param {Object} newPasswordData contains 'password' and 'confirmPassword'
       */
      $scope.setNewPassword = function (newPasswordData) {
        $scope.submitted = true;
        $scope.passwordMismatch = false;

        if (!newPasswordData.password || newPasswordData.password.length < 6) {
          return;
        }

        if (newPasswordData.password !== newPasswordData.confirmPassword) {
          $scope.passwordMismatch = true;
          return;
        }

        $scope.isUnderSubmission = true;

        $http.post('/api/passwordReset/' + encodeURIComponent($scope.token), { password: newPasswordData.password })
          .success(function (data) {
            $scope.isUnderSubmission = false;
            $scope.passwordResetSuccess = true;
          })
          .error(function (data) {
            $scope.isUnderSubmission = false;
            $scope.tokenError = true;
            $scope.tokenValid = false;
            $scope.tokenErrorMessage = (data && data.msg) ? data.msg : 'Problem resetting your password. Please try again.';
          });
      };

    }]);
