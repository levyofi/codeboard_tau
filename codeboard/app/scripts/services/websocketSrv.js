/**
 * Service that provides WebSocket functionality, specifically designed
 * to work well with the Mantra backend service.
 *
 * Calling the service returns the object with functions to connect, close
 * or send data over the WebSocket.
 *
 * Created by hce on 28/08/15.
*/


angular.module('codeboardApp')
  .factory('WebsocketSrv', ['$websocket', '$log', function ($websocket, $log) {
    'use strict';

    // reference to the WS instance
    var ws = null;


    /**
     * Function to connects to a websocket.
     * @param {string} aWeSocketUrl the Url of the websocket
     * @param {string} aStartUrl
     * @param onWSDataCallback
     * @param onWSCloseCallback
     */
    var connect = function(aWeSocketUrl, onWSOpenCallback, onWSDataCallback, onWSCloseCallback) {

      var wsUrl = aWeSocketUrl || '';
      if (wsUrl) {
        var isHttps = window.location.protocol === 'https:';
        var wsProtocol = isHttps ? 'wss://' : 'ws://';
        var isRelative = wsUrl.indexOf('/') === 0;
        var hasLocalhostMantraPort = wsUrl.indexOf(':9090') !== -1;
        var isMixedContent = isHttps && wsUrl.indexOf('ws://') === 0;

        // If the URL is relative, points to localhost port 9090 (unreachable through tunnels / remote clients),
        // or violates mixed content security on HTTPS, route through current host/tunnel on port 3000 (which proxies to Mantra)
        if (isRelative || hasLocalhostMantraPort || isMixedContent) {
          var pathAndQuery = wsUrl.replace(/^wss?:\/\/[^\/]+/, '');
          wsUrl = wsProtocol + window.location.host + (pathAndQuery.charAt(0) === '/' ? pathAndQuery : '/' + pathAndQuery);
        }
      }

      $log.debug('websocketSrvjs.connect: Connecting to WebSocket URL: ' + wsUrl);

      var wsErrorOccurred = false;
      var pendingReads = 0;
      var isClosed = false;

      var triggerCloseIfDone = function() {
        if (isClosed && pendingReads === 0 && onWSCloseCallback) {
          onWSCloseCallback(wsErrorOccurred);
        }
      };

      // create the WS connection
      ws = $websocket(wsUrl);

      // Attempt to configure arraybuffer binaryType if socket object exists
      if (ws.socket) {
        try { ws.socket.binaryType = 'arraybuffer'; } catch (e) {}
      }

      // when the WS is open, we call the start Url
      ws.onOpen(function() {
        if (ws.socket) {
          try { ws.socket.binaryType = 'arraybuffer'; } catch (e) {}
        }
        if (onWSOpenCallback) {
          onWSOpenCallback();
        }
      });

      // when a new message is received over the WS
      ws.onMessage(function(msg) {
        if (typeof ArrayBuffer !== 'undefined' && msg.data instanceof ArrayBuffer) {
          var decodedText = '';
          if (typeof TextDecoder !== 'undefined') {
            decodedText = new TextDecoder('utf-8').decode(msg.data);
          } else {
            var bytes = new Uint8Array(msg.data);
            for (var i = 0; i < bytes.length; i++) {
              decodedText += String.fromCharCode(bytes[i]);
            }
          }
          if (onWSDataCallback) {
            onWSDataCallback(decodedText);
          }
        } else if (typeof Blob !== 'undefined' && msg.data instanceof Blob) {
          pendingReads++;
          var reader = new FileReader();
          reader.onload = function() {
            pendingReads--;
            if (onWSDataCallback) {
              onWSDataCallback(reader.result);
            }
            triggerCloseIfDone();
          };
          reader.onerror = function() {
            pendingReads--;
            triggerCloseIfDone();
          };
          reader.readAsText(msg.data);
        } else {
          if (onWSDataCallback) {
            onWSDataCallback(msg.data);
          }
        }
      });

      // when the WS is closed
      ws.onClose(function() {
        $log.debug('websocketSrvjs.onClose: the websocket connection was closed!');
        isClosed = true;
        triggerCloseIfDone();
      });

      // when there's an error
      ws.onError(function(err) {
        $log.debug('websocketSrvjs.onError: websocket error', err);
        wsErrorOccurred = true;
      });

    };

    /**
     * Closes the websocket.
     * @param {boolean} [aForceClose=false] force the closing
     */
    var close = function(aForceClose) {
      var lForceClose = aForceClose || false;
      ws.close(lForceClose);
    };

    /**
     * Send data over the WebSocket.
     * @param {string} aInputData - the data to send
     */
    var sendData = function(aInputData) {
      if (ws && ws.readyState === 1) {
        // readyState 1 is: connection is open and ready to communicate
        // (see: https://developer.mozilla.org/en-US/docs/Web/API/WebSocket#Ready_state_constants)
        $log.debug('WebsocketSrvjs.sendData: sending data ' + aInputData);
        ws.send(aInputData);
      }
      else {
        $log.debug('WebsocketSrvjs.sendData: not sending data; WS not initialized or readyState not 1');
      }
    };

    // the object we return
    return {
      connect: connect,
      close: close,
      sendData: sendData
    };

  }]);
