const std = @import("std");

// Exits with 7, from a value the standard library computes. A Zig that came without the lib/ directory beside its
// binary cannot compile this, so a successful run proves the whole tree was cached and found, not only the binary.
pub fn main() u8 {
    return std.math.maxInt(u8) - 248;
}
