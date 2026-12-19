package org.clopsie.app.link

import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.obj
import java.io.File

/** Loads shared Link v1 conformance fixtures from packages/link-core directly. */
object ConformanceFixtures {
    fun load(name: String): String {
        val streams = listOf(
            Thread.currentThread().contextClassLoader?.getResourceAsStream("conformance/$name"),
            Thread.currentThread().contextClassLoader?.getResourceAsStream(name),
            ConformanceFixtures::class.java.classLoader?.getResourceAsStream("conformance/$name"),
            ConformanceFixtures::class.java.classLoader?.getResourceAsStream(name),
        )
        for (stream in streams) {
            if (stream != null) stream.use { return it.readBytes().toString(Charsets.UTF_8) }
        }
        var directory: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (directory != null) {
            val candidate = File(directory, "packages/link-core/test/fixtures/conformance/$name")
            if (candidate.isFile) return candidate.readText(Charsets.UTF_8)
            directory = directory.parentFile
        }
        throw IllegalStateException("Shared conformance fixture $name was not found")
    }

    fun loadObject(name: String): JsonValue.Obj = Json.parse(load(name)).obj(name)
}
