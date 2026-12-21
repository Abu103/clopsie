package org.clopsie.app.core

/**
 * Copies a collection that another thread may mutate into a stable list.
 *
 * Do not use Kotlin's `toList()` / `toMap()` here: for a Collection with a
 * single element they read `size` and then call `iterator().next()`, which
 * throws NoSuchElementException if the last element is removed in between
 * (issue #83: shutdown racing a closing session). `ArrayList(collection)`
 * copies through `toArray()`, which tolerates the removal.
 */
internal fun <T> Collection<T>.concurrentSnapshot(): List<T> = ArrayList(this)

/**
 * Copies a collection that another thread may mutate into a stable set.
 *
 * Do not use Kotlin's `toSet()` here: for a single-element non-List
 * Collection it reads `size` and then calls `iterator().next()`, the same
 * race as issue #83. `LinkedHashSet(collection)` adds elements through the
 * weakly consistent iterator instead.
 */
internal fun <T> Collection<T>.concurrentSnapshotSet(): Set<T> = LinkedHashSet(this)
