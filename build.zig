const std = @import("std");
const zmpl_build = @import("zmpl");

pub fn build(b: *std.Build) !void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const templates_paths = try zmpl_build.templatesPaths(
        b.graph.io,
        b.allocator,
        &.{
            .{ .prefix = "", .path = &.{
                ".",
            } },
        },
    );
    const exe = b.addExecutable(.{
        .name = "play-zig",
        .root_module = b.createModule(.{
            .root_source_file = b.path("play.zig"),
            .target = target,
            .optimize = optimize,
        }),
    });
    exe.root_module.link_libc = true;
    exe.root_module.linkSystemLibrary("sqlite3", .{});
    exe.root_module.addImport("zmpl", b.dependency("zmpl", .{
        .target = target,
        .optimize = optimize,
        .zmpl_templates_paths = templates_paths,
        .sanitize = false,
    }).module("zmpl"));
    exe.root_module.addImport("httpz", b.dependency("httpz", .{
        .target = target,
        .optimize = optimize,
    }).module("httpz"));
    b.installArtifact(exe);
    const run_cmd = b.addRunArtifact(exe);
    run_cmd.step.dependOn(b.getInstallStep());

    const run_step = b.step("run", "Run the app");
    run_step.dependOn(&run_cmd.step);
}
