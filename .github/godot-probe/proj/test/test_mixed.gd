extends GutTest

func test_a_fail_then_error():
	assert_eq(1, 2, "first")
	var x = null
	x.foo()

func test_b_error_then_fail():
	push_error("early")
	assert_eq(1, 2, "second")

func test_c_fail_test():
	fail_test("explicit")

func test_d_pass_test():
	pass_test("ok")

func test_e_two_fails():
	assert_eq(1, 2, "one")
	assert_eq(3, 4, "two")

func test_f_helper():
	_check()

func _check():
	assert_eq(5, 5)

func test_g_warning():
	push_warning("careful")
	assert_true(true)

func before_all():
	pass
