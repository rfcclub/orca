using Xunit;
using Demo;
namespace Demo.Tests;

public class ValueTests
{
    [Fact] public void value_two() { Assert.Equal(2, Values.Value()); }
}
