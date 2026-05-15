/*
 *  AE Deadline Submitter — Bootstrap Loader
 *  Install this to: File > Scripts > Script UI Panel
 *  Loads the latest submitter from the shared NAS location.
 */
(function(thisObj) {

    var WIN_PATH = "R:\\01_PRODUCTION_ASSETS\\04_TOOLS\\DEADLINE SUBMITTER\\dont_delete\\AE Deadline Submitter Sourcecode.jsx";
    var MAC_PATH = "/Volumes/02_Assets/01_PRODUCTION_ASSETS/04_TOOLS/DEADLINE SUBMITTER/dont_delete/AE Deadline Submitter Sourcecode.jsx";

    var scriptFile = new File($.os.indexOf("Win") !== -1 ? WIN_PATH : MAC_PATH);

    if (!scriptFile.exists) {
        alert(
            "Could not find the Deadline Submitter on the NAS.\n\n" +
            "Expected path:\n" + scriptFile.fsName + "\n\n" +
            "Make sure the NAS is mounted and try again."
        );
        return;
    }

    // Pass panel context to the loaded script via a global
    $.global.__deadlineSubmitterPanel = thisObj;

    $.evalFile(scriptFile);

}(this));
