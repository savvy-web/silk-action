#!/usr/bin/env bats

# One thing from each library the plan installs, loaded by name from BATS_LIB_PATH.

setup() {
	bats_load_library bats-support
	bats_load_library bats-assert
	bats_load_library bats-file
	bats_load_library bats-mock
}

@test "bats-assert checks what a command printed" {
	run echo "hello"
	assert_success
	assert_output "hello"
}

@test "bats-file checks a file" {
	touch "$BATS_TEST_TMPDIR/made"
	assert_file_exists "$BATS_TEST_TMPDIR/made"
}

@test "bats-mock stubs a command" {
	stub date "* : echo stubbed"
	run date +%Y
	assert_output "stubbed"
	unstub date
}
