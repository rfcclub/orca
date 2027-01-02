#include <gtest/gtest.h>
#include "value.h"

TEST(Value, value_two) {
  EXPECT_EQ(value(), 2);
}
