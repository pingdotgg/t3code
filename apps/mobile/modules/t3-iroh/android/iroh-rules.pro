# UniFFI and JNA look up native methods and structures by name.
-keep class computer.iroh.** { *; }
-keep class com.sun.jna.** { *; }
# JNA has optional desktop window support that Android lacks.
-dontwarn java.awt.**
