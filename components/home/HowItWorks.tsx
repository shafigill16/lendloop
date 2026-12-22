const STEPS = [
  {
    title: "List a tool",
    text: "Add what you're happy to lend, with its category and condition.",
  },
  {
    title: "Ask to borrow",
    text: "Pick the days you need it. The owner decides; nothing is booked until they approve.",
  },
  {
    title: "Get notified",
    text: "Emails go out when you ask and when you get an answer, and an overdue loan gets a reminder.",
  },
];

export function HowItWorks() {
  return (
    <section aria-labelledby="how-it-works" className="flex flex-col gap-4">
      <h2 id="how-it-works" className="text-lg font-medium">
        How it works
      </h2>
      <ol role="list" className="grid gap-3 md:grid-cols-3">
        {STEPS.map((step, index) => (
          <li
            key={step.title}
            className="flex flex-col gap-3 rounded-xl p-4 ring-1 ring-foreground/10"
          >
            <span
              aria-hidden="true"
              className="flex size-7 items-center justify-center rounded-full bg-foreground text-sm font-medium text-background"
            >
              {index + 1}
            </span>
            <h3 className="font-medium">{step.title}</h3>
            <p className="text-sm text-muted-foreground">{step.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
