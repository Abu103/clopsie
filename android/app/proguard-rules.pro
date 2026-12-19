# Clopsie ProGuard rules.

# PrivilegeManager.shizukuNewProcess reaches this private Shizuku API method by
# reflection because Shizuku 13.1.x deprecated Shizuku.newProcess before removing
# it in API 14. Keep just that member; no package-wide keep rules.
-keepclassmembers class rikka.shizuku.Shizuku {
    static *** newProcess(java.lang.String[], java.lang.String[], java.lang.String);
}

# BrokerMain is started through app_process by class name, so R8 must keep the
# entry point and everything it reaches.
-keep class org.clopsie.app.bridge.broker.BrokerMain {
    public static void main(java.lang.String[]);
}
