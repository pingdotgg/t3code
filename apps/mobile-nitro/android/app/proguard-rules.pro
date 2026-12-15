# Native code reaches Nitro, Nitro UI and the app's Modules by class and member name: fbjni
# kJavaDescriptor/findClassStatic lookups, Java_* JNI exports (GhosttyBridge, T3HighlightsNative),
# nitrogen-generated specs, and the CLI's generated com.margelo.nitroui.runtime autolinking.
# Only part of that surface is @DoNotStrip/@Keep, so keep the whole namespace intact.
-keep class com.margelo.** { *; }

# nitro-core resolves these Kotlin types from JNI. Its consumer-rules.pro does not apply because
# :runtime compiles nitro-core's sources directly, so restate it here.
-keep class kotlin.Unit {
    public static final kotlin.Unit INSTANCE;
}
-keep class kotlin.ULong {
    <init>(long);
    long unbox-impl();
}
