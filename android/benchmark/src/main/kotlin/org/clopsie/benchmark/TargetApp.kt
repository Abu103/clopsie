package org.clopsie.benchmark

import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until

const val TARGET_PACKAGE = "org.clopsie.app"

/** Compose test tags exposed as resource ids via testTagsAsResourceId. */
val TAB_TAGS = listOf("tab_providers", "tab_link", "tab_library", "tab_settings", "tab_record")

const val SCREEN_LIST_TAG = "screen_list"

internal fun UiDevice.findRequired(by: androidx.test.uiautomator.BySelector, timeoutMs: Long = 5_000): UiObject2 =
    wait(Until.findObject(by), timeoutMs) ?: error("Timed out waiting for $by")

internal fun UiDevice.tapTab(tag: String) {
    findRequired(By.res(tag)).click()
    waitForIdle()
}
