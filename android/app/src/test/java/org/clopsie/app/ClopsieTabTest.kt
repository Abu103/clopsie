package org.clopsie.app

import org.clopsie.app.ui.ClopsieTab
import org.junit.Assert.assertEquals
import org.junit.Test

class ClopsieTabTest {
    @Test
    fun exposesTheBaseNavigationInOrder() {
        assertEquals(
            listOf("Record", "Library", "AI", "Link", "Settings"),
            ClopsieTab.entries.map { it.label },
        )
    }
}
