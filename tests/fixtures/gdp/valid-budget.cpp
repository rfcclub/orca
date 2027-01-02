// A spending budget: a charge is refused once it would pass the limit.
class Budget {
 public:
  explicit Budget(int limit) : limit_(limit < 0 ? 0 : limit) {}

  // gdp: law spent never passes the limit: spent_ <= limit_
  bool charge(int cost) {
    if (cost < 0 || cost > limit_ - spent_) return false;
    spent_ += cost;
    return true;
  }

 private:
  int limit_;
  int spent_ = 0;
};
