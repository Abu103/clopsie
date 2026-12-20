package org.clopsie.app.bridge

import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.requireString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class BridgeClientStreamTest {
    private class NoopCallbacks : BridgeClientCallbacks {
        override fun onIntent(journal: JournalEntry, audit: AuditDraft): Boolean = true

        override fun onResult(
            planId: String,
            journalId: String,
            journalState: String,
            after: JsonValue?,
            journalExtra: JsonValue?,
            journalError: String?,
            audit: AuditDraft,
        ) = Unit

        override fun onAudit(draft: AuditDraft): Boolean = true

        override fun onClosed(unexpected: Boolean) = Unit
    }

    @Test
    fun readStreamStopsAssemblingAtThePerOperationCap() {
        val toClient = PipedOutputStream()
        val clientInput = PipedInputStream(toClient)
        val clientOutput = PipedOutputStream()
        val fromClient = PipedInputStream(clientOutput)
        val client = BridgeClient(clientInput, clientOutput, NoopCallbacks())
        client.startReader()
        val outcome = CompletableFuture<Pair<JsonValue.Obj, ByteArray>>()
        val caller = thread(name = "read-stream-test") {
            try {
                outcome.complete(client.readStream("logs.logcat", JsonValue.Obj(emptyMap()), timeoutMs = 15_000))
            } catch (error: Throwable) {
                outcome.completeExceptionally(error)
            }
        }
        try {
            val request = BridgeFraming.decodeJsonObject(BridgeFraming.readFrame(fromClient)!!.payload)
            val transferId = request.requireString("transferId")
            val id = request.requireString("id")
            val chunk = ByteArray(BridgeFraming.MAX_BINARY_FRAME - BridgeFraming.BINARY_HEADER_SIZE)
            val overCap = 8L * 1024 * 1024 + 1024
            var offset = 0L
            while (offset < overCap) {
                BridgeFraming.writeBinaryChunk(toClient, transferId, offset, chunk)
                offset += chunk.size
            }
            BridgeFraming.writeJson(
                toClient,
                buildJson {
                    put("type", "response")
                    put("id", id)
                    put("ok", true)
                    put("data", buildJson { put("done", true) })
                },
            )
            try {
                outcome.get(15, TimeUnit.SECONDS)
                fail("readStream must reject more than the per-operation cap")
            } catch (error: ExecutionException) {
                assertTrue(error.cause is BridgeException)
                assertEquals("STREAM_TOO_LARGE", (error.cause as BridgeException).code)
            }
        } finally {
            client.close()
            caller.join(5_000)
        }
    }
}
