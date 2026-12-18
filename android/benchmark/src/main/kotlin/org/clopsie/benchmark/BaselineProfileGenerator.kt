package org.clopsie.benchmark

import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class BaselineProfileGenerator {
    @get:Rule
    val baselineProfileRule = BaselineProfileRule()

    @Test
    fun startup() = baselineProfileRule.collect(
        packageName = TARGET_PACKAGE,
        includeInStartupProfile = true,
        stableIterations = 2,
        maxIterations = 5,
    ) {
        startActivityAndWait()
        device.waitForIdle()
    }

    @Test
    fun tabSwitchAndScroll() = baselineProfileRule.collect(
        packageName = TARGET_PACKAGE,
        includeInStartupProfile = false,
        stableIterations = 2,
        maxIterations = 5,
    ) {
        startActivityAndWait()
        device.findRequired(By.res("tab_providers"))
        for (tab in TAB_TAGS) {
            device.tapTab(tab)
        }
        device.tapTab("tab_link")
        val list = device.findRequired(By.res(SCREEN_LIST_TAG))
        list.setGestureMargin(device.displayWidth / 5)
        repeat(2) { index ->
            list.fling(if (index % 2 == 0) Direction.DOWN else Direction.UP)
            device.waitForIdle()
        }
    }
}
