### Fixed
- An attachment whose upload stalls (a phone changing networks) no longer holds its tile at
  "Uploading" with Attach and Send turned off until the page is reloaded: the upload gives up after
  30 seconds plus the time a slow mobile link needs for its size, and the tile shows Failed with
  Retry. A failed upload is now logged by the browser's connection diagnostics and by the server,
  with the pane, the file's type and size and the error code, never the file's name or contents.
