package org.clopsie.app.bridge.broker

/**
 * Pure helpers for reading /proc process trees as a fallback when process
 * group signalling is unavailable. No shell or process-name matching is used.
 */
object ProcessTree {
    fun parseChildrenFile(text: String): List<Int> =
        text.split(Regex("\\s+")).mapNotNull { it.trim().toIntOrNull() }.filter { it > 0 }

    /** Parses `pid (comm) state ppid ...`; command names may contain spaces or parentheses. */
    fun parseStatPpid(text: String): Pair<Int, Int>? {
        val open = text.indexOf('(')
        val close = text.lastIndexOf(')')
        if (open <= 0 || close <= open || close + 2 >= text.length) return null
        val pid = text.substring(0, open).trim().toIntOrNull() ?: return null
        val rest = text.substring(close + 1).trim().split(Regex("\\s+"))
        if (rest.size < 2) return null
        val ppid = rest[1].toIntOrNull() ?: return null
        return pid to ppid
    }

    fun buildParentMap(statLines: List<String>): Map<Int, List<Int>> {
        val children = LinkedHashMap<Int, MutableList<Int>>()
        for (line in statLines) {
            val parsed = parseStatPpid(line) ?: continue
            children.getOrPut(parsed.second) { ArrayList() }.add(parsed.first)
        }
        return children
    }

    fun descendants(rootPid: Int, childrenMap: Map<Int, List<Int>>, maxNodes: Int = 512): List<Int> {
        val result = ArrayList<Int>()
        val seen = HashSet<Int>()
        val queue = ArrayDeque<Int>()
        queue.add(rootPid)
        seen.add(rootPid)
        while (queue.isNotEmpty() && result.size < maxNodes) {
            val current = queue.removeFirst()
            for (child in childrenMap[current].orEmpty()) {
                if (seen.add(child) && child > 0 && child != rootPid) {
                    result.add(child)
                    queue.add(child)
                    if (result.size >= maxNodes) break
                }
            }
        }
        return result
    }
}
