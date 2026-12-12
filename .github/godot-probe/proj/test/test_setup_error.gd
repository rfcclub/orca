extends GutTest

func before_each():
	var x = null
	x.bar()

func test_s_one():
	assert_true(true)
