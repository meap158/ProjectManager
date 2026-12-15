// Entry point for `npm run launch`, launch.bat, launch.ps1 and launch.sh. It only loads the launcher.
//
// Keep the launcher's own file name out of this process's command line. Other projects on this
// machine clean up with a filter on the command line of every node.exe, and one of them
// ("... -match 'wp-playground|launch.mjs' ... taskkill /T /F") ended this launcher and the server
// under it about every 20 minutes (2026-12-16, PM-332 again). A process started from this file
// does not match that filter.
import './launch.mjs';
