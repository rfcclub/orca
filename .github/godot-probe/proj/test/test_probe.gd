extends GutTest

func test_calc_001_passes():
	assert_eq(1 + 1, 2)

func test_calc_002_fails():
	assert_eq(1 + 1, 3, "sum")

func test_calc_003_runtime_error():
	var x = null
	x.foo()
	assert_true(true)

func test_calc_004_pending():
	pending("later")

func test_calc_005_no_asserts():
	var y = 1

func test_calc_006_message_xml():
	assert_eq("<a>&\"", "b", "</failure><testcase name=\"x\">")

func test_calc_007_push_error():
	push_error("boom")
	assert_true(true)

class TestInner:
	extends GutTest
	func test_inner_passes():
		assert_true(true)
