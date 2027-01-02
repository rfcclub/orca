extends GutTest

const Value = preload("res://src/value.gd")

func test_value_two():
	assert_eq(Value.value(), 2)
