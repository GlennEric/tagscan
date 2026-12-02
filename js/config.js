// Settings you are likely to change. Everything else in js/ is logic.

export const CONFIG = {
  // Your Apps Script web app. VERIFY THIS before first use — the deployment
  // id changes every time you redeploy with a new version.
  endpoint:
    'https://script.google.com/macros/s/AKfycbyNw3ZJzznpQGamLzzBIbiGfE2LmAi9gUcsFOZ_7DOHZFB4uhmtVu6lznfzWv64nZOp/exec',

  // Shared secret, must match SECRET in server/Code.gs. Change both together.
  // This stops a stray request writing to your sheet; it is not real security,
  // because anyone holding the APK can read it.
  token: 'change-me',

  // Location codes offered in the picker when the device has never reached the
  // server. Once a sync succeeds, the server's list replaces these.
  fallbackLocations: [
    { code: 'TAXI-DOCK', name: 'Taxidermy loading dock' },
    { code: 'TANN-DOCK', name: 'Tannery loading dock' },
    { code: 'SALT-ROOM', name: 'Salt room (unspecified cubby)' },
  ],

  // End a session automatically after this many seconds with no new scan.
  // 0 disables it. The operator can always end a session by hand.
  idleTimeoutSec: 0,

  // Give up on an upload attempt after this long, then queue for retry.
  uploadTimeoutMs: 15000,
};
