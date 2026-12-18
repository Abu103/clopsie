# Clopsie ProGuard rules.

# PrivilegeManager.shizukuNewProcess reaches this private Shizuku API method by
# reflection because Shizuku 13.1.x deprecated Shizuku.newProcess before removing
# it in API 14. Keep just that member; no package-wide keep rules.
-keepclassmembers class rikka.shizuku.Shizuku {
    static *** newProcess(java.lang.String[], java.lang.String[], java.lang.String);
}
