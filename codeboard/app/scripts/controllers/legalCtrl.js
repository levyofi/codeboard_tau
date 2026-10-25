'use strict';

angular.module('codeboardApp')
  .controller('LegalCtrl', ['$scope', '$route', '$routeParams', '$location', '$anchorScroll', '$timeout',
    function ($scope, $route, $routeParams, $location, $anchorScroll, $timeout) {

      // Resolve docId from all possible sources to prevent race conditions during route transition
      var getDocId = function () {
        var doc = '';
        if ($routeParams && $routeParams.docId) {
          doc = $routeParams.docId;
        } else if ($route.current && $route.current.params && $route.current.params.docId) {
          doc = $route.current.params.docId;
        } else {
          // Fallback to URL path parsing (e.g. /legal/terms or /terms)
          var pathParts = ($location.path() || '').split('/').filter(Boolean);
          if (pathParts.length >= 2 && pathParts[0] === 'legal') {
            doc = pathParts[1];
          } else if (pathParts.length === 1 && pathParts[0] !== 'legal') {
            doc = pathParts[0];
          }
        }

        // Clean docId (lowercase, strip trailing slashes, query or hash)
        doc = (doc || '').toLowerCase().trim();
        if (doc === 'acceptable-use') {
          doc = 'acceptableuse';
        }

        // Default to terms if at /legal with no docId specified
        if (!doc) {
          doc = 'terms';
        }

        return doc;
      };

      $scope.getUrlOfPartial = function () {
        var docId = getDocId();
        var validDocs = ['terms', 'privacy', 'acceptableuse'];
        if (validDocs.indexOf(docId) !== -1) {
          return 'partials/legal/' + docId + '.html';
        }
        return 'partials/404.html';
      };

      $scope.gotoAnchor = function (anchorId) {
        if ($location.hash() !== anchorId) {
          $location.hash(anchorId);
        }
        $timeout(function () {
          $anchorScroll();
        }, 50);
      };

      // If page loaded with an anchor in URL, scroll to it after include is rendered
      if ($location.hash()) {
        $timeout(function () {
          $anchorScroll();
        }, 200);
      }

    }]);
