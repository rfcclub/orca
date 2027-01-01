package demo;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class CalcTest {
  @Test
  void value_three() { assertEquals(5, demo.Calc.add(2, 3)); }
}
