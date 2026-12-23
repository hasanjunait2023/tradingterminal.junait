# Trade copier

> সংক্ষেপে: একটি মাস্টার অ্যাকাউন্ট, ফলোয়াররা নিজের রিস্ক % বা লট মাল্টিপ্লায়ার দিয়ে কপি করে। ডিফল্ট বন্ধ; চালুর পরে খোলা পজিশনই শুধু কপি হয়।

The **Copier** panel (Ctrl+K > "Open Trade copier").

- One master; followers copy by their own risk % or a lot multiplier, with a symbol map per follower.
- Off by default. Only positions opened after you turn it on are copied, and switching it on asks you to confirm.
- Every copy goes through the follower's own risk rules.
- A prop account copies only when its firm allows it (`allow_copy_trading` in its prop settings).
- Settings change on the PC only.
