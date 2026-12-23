// Shown when the page is opened without the server.
window.SAMPLE = {
  "id": "sample",
  "title": "Master theorem",
  "nodes": [
    {
      "id": "a",
      "parent": null,
      "from": null,
      "turns": [
        {
          "id": "t1",
          "quote": null,
          "prompt": "What is the master theorem",
          "reply": "The **Master Theorem** is a shortcut for solving divide-and-conquer recurrence relations of the form:\n\n$$T(n) = aT\\!\\left(\\frac{n}{b}\\right) + f(n)$$\n\nwhere $a \\ge 1$ is the number of subproblems, $b > 1$ is how much smaller each one gets, and $f(n)$ is the cost of splitting and combining.\n\nIt compares $f(n)$ with the work done at the leaves of the recursion tree, which is $n^{\\log_b a}$. If the leaves dominate, they set the cost. If $f(n)$ dominates, it does. If they tie, you pick up an extra $\\log n$.",
          "model": "sonnet",
          "status": "done",
          "tools": []
        }
      ]
    },
    {
      "id": "b",
      "parent": "a",
      "from": "t1",
      "turns": [
        {
          "id": "t2",
          "quote": null,
          "prompt": "explain the origin of the master theorem",
          "reply": "The Master Theorem has two \"origins\": the **historical origin** (who formalized and named it) and the **mathematical origin** (where the formula and its three cases actually come from).\n\n**Historical.** Bentley, Haken and Saxe published the method in 1980. The name was popularised by the textbook *Introduction to Algorithms*.\n\n**Mathematical.** Draw the recursion tree and add up its levels. Level $i$ has $a^i$ nodes, each costing $f(n/b^i)$. If $f(n) = \\Theta(n^{\\log_b a})$, every level costs the same, so the total is one level times the number of levels.",
          "model": "opus",
          "status": "done",
          "tools": []
        },
        {
          "id": "t3",
          "quote": "If $f(n) = \\Theta(n^{\\log_b a})$, every level costs the same",
          "prompt": "can you derive this case?",
          "reply": "To derive Case 2 rigorously, we start from the general recursion-tree sum for $T(n) = aT(n/b) + f(n)$:\n\n$$T(n) = \\Theta\\!\\left(n^{\\log_b a}\\right) + \\sum_{i=0}^{\\log_b n - 1} a^i f\\!\\left(\\frac{n}{b^i}\\right)$$\n\nSubstitute $f(n) = n^{\\log_b a}$. Each term becomes\n\n$$a^i \\left(\\frac{n}{b^i}\\right)^{\\log_b a} = a^i \\cdot \\frac{n^{\\log_b a}}{a^i} = n^{\\log_b a}$$\n\nThe $a^i$ cancels, so all $\\log_b n$ terms are equal and\n\n$$T(n) = \\Theta\\!\\left(n^{\\log_b a} \\log n\\right)$$",
          "model": "opus",
          "status": "done",
          "tools": []
        },
        {
          "id": "t9",
          "quote": null,
          "prompt": "check it on binary search",
          "reply": "Binary search makes **one** call on **half** the input with constant extra work, so $a = 1$, $b = 2$ and $f(n) = \\Theta(1)$.\n\n$$n^{\\log_2 1} = n^0 = 1$$\n\nThat matches $f(n)$, so Case 2 applies and $T(n) = \\Theta(\\log n)$, as expected.",
          "model": "opus",
          "status": "done",
          "tools": []
        }
      ]
    },
    {
      "id": "c",
      "parent": "a",
      "from": "t1",
      "turns": [
        {
          "id": "t4",
          "quote": "the work done at the leaves of the recursion tree",
          "prompt": "what does this mean?",
          "reply": "Think of a divide-and-conquer algorithm as a tree of function calls. When you run it, you spend time in two fundamentally different places.\n\n**Inside the tree**, each call splits its input and combines the results. That is $f(n)$.\n\n**At the leaves**, the input is too small to split, so each call does constant work. The tree is $\\log_b n$ levels deep, which gives $a^{\\log_b n} = n^{\\log_b a}$ leaves.",
          "model": "sonnet",
          "status": "done",
          "tools": []
        },
        {
          "id": "t5",
          "quote": null,
          "prompt": "show me with merge sort",
          "reply": "Merge sort makes **two** calls on **half** the input, then merges in linear time:\n\n$$T(n) = 2T\\!\\left(\\frac{n}{2}\\right) + \\Theta(n)$$\n\nHere $a = 2$ and $b = 2$, so there are $n^{\\log_2 2} = n$ leaves. The merge at the top also costs $n$. That is a tie, so\n\n$$T(n) = \\Theta(n \\log n)$$",
          "model": "sonnet",
          "status": "done",
          "tools": []
        }
      ]
    },
    {
      "id": "e",
      "parent": "a",
      "from": "t1",
      "turns": [
        {
          "id": "t6",
          "quote": null,
          "prompt": "when does it not work?",
          "reply": "It has gaps. The usual example is\n\n$$T(n) = 2T\\!\\left(\\frac{n}{2}\\right) + \\frac{n}{\\log n}$$\n\nThe leaves cost $n$, and $n/\\log n$ is smaller, but only by a log factor. Case 1 needs it to be **polynomially** smaller, so the basic theorem says nothing.\n\nIt also fails when the subproblems have different sizes, as in $T(n) = T(n/3) + T(2n/3) + n$.",
          "model": "opus",
          "status": "done",
          "tools": []
        },
        {
          "id": "t7",
          "quote": "when the subproblems have different sizes",
          "prompt": "is there a version that handles this?",
          "reply": "Yes, the **Akra-Bazzi method** (1998). For $T(n) = \\sum_i a_i T(b_i n) + g(n)$, find the $p$ that satisfies $\\sum_i a_i b_i^p = 1$. Then\n\n$$T(n) = \\Theta\\!\\left(n^p\\left(1 + \\int_1^n \\frac{g(u)}{u^{p+1}}\\,du\\right)\\right)$$\n\nFor the thirds example, $p = 1$ because $\\frac13 + \\frac23 = 1$. The integral gives $\\log n$, so $T(n) = \\Theta(n \\log n)$.",
          "model": "opus",
          "status": "done",
          "tools": []
        }
      ]
    },
    {
      "id": "d",
      "parent": "c",
      "from": "t4",
      "turns": [
        {
          "id": "t8",
          "quote": "the input is too small to split",
          "prompt": "what if the leaves are the expensive part?",
          "reply": "Then you are in **Case 1**, and the splitting cost disappears from the answer.\n\nStrassen's matrix multiplication is a good example. It makes 7 calls on half-size matrices:\n\n$$T(n) = 7T\\!\\left(\\frac{n}{2}\\right) + \\Theta(n^2)$$\n\nThere are $n^{\\log_2 7} \\approx n^{2.81}$ leaves, which beats $n^2$, so $T(n) = \\Theta(n^{\\log_2 7})$.",
          "model": "haiku",
          "status": "done",
          "tools": []
        }
      ]
    }
  ]
};
