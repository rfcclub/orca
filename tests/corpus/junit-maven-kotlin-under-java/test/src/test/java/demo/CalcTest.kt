package demo

import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Assertions.assertEquals

class CalcTest {
  @Test
  fun value_two() { assertEquals(5, Calc.add(2, 3)) }
}
