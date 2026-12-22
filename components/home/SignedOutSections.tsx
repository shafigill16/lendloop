"use client";

import { Unauthenticated } from "convex/react";
import { Documentation } from "@/components/home/Documentation";
import { HowItsBuilt } from "@/components/home/HowItsBuilt";
import { HowItWorks } from "@/components/home/HowItWorks";

// The introduction for a stranger. Nothing here for someone who is signed in, or while that is
// still being checked: members have the app itself.
export function SignedOutSections() {
  return (
    <Unauthenticated>
      <HowItWorks />
      <HowItsBuilt />
      <Documentation />
    </Unauthenticated>
  );
}
