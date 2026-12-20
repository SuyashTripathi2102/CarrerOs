import {
  actionFor,
  canonicalTech,
  DEFAULT_ROLE_PROFILE,
  eligibility,
  experienceVerdict,
  roleRelevance,
  specializationBreakdown,
  targetFit,
  type JobClassification,
  type RoleProfile,
  type TargetFit,
} from './role-classification';

const SUYASH: RoleProfile = { ...DEFAULT_ROLE_PROFILE, yearsExperience: 2 };

function classification(over: Partial<JobClassification> = {}): JobClassification {
  return {
    primaryFunction: 'SOFTWARE_ENGINEERING',
    roleFamily: 'FULL_STACK',
    specialization: ['WEB'],
    codingIntensity: 'PRIMARY',
    developmentConfidence: 95,
    seniority: 'MID',
    minimumYears: 2,
    maximumYears: 4,
    requiredSkills: ['Node.js', 'React'],
    preferredSkills: [],
    responsibilities: [],
    developmentEvidence: ['Build backend services'],
    nonDevelopmentEvidence: [],
    classificationReason: 'builds web software end to end',
    ...over,
  };
}

describe('targetFit', () => {
  it('accepts the target families', () => {
    for (const roleFamily of DEFAULT_ROLE_PROFILE.targetFamilies) {
      expect(targetFit(classification({ roleFamily }), SUYASH)).toBe('TARGET');
    }
  });

  it('marks adjacent families adjacent, not target', () => {
    expect(targetFit(classification({ roleFamily: 'SOLUTIONS_ENGINEERING' }), SUYASH)).toBe('ADJACENT');
    expect(targetFit(classification({ roleFamily: 'FRONTEND' }), SUYASH)).toBe('ADJACENT');
  });

  it('rejects excluded families outright', () => {
    for (const roleFamily of DEFAULT_ROLE_PROFILE.excludedFamilies) {
      expect(targetFit(classification({ roleFamily }), SUYASH)).toBe('NON_TARGET');
    }
  });
});

describe('roleRelevance is reported separately from resume match', () => {
  it('scores a genuine full-stack role high', () => {
    expect(roleRelevance(classification(), SUYASH)).toBeGreaterThanOrEqual(90);
  });

  // The Paytm Tag Manager role: 65% resume match, and the wrong kind of work.
  it('scores a marketing-analytics role low despite JavaScript overlap', () => {
    const tagManager = classification({
      primaryFunction: 'MARKETING_GROWTH',
      roleFamily: 'DIGITAL_MARKETING',
      codingIntensity: 'OCCASIONAL',
      developmentConfidence: 25,
    });
    expect(roleRelevance(tagManager, SUYASH)).toBeLessThan(30);
  });
});

describe('experienceVerdict — a band, not an equation', () => {
  it.each([
    [0, true, false],
    [1, true, false],
    [2, true, false],
    [3, true, true], // one year over: stretch, may CONSIDER, never auto-APPLY
    [4, false, false],
    [5, false, false],
    [6, false, false],
  ])('minimumYears %i → eligible=%s capsAtConsider=%s', (min, eligible, caps) => {
    const v = experienceVerdict(classification({ minimumYears: min }), 2);
    expect(v.eligible).toBe(eligible);
    expect(v.capsAtConsider).toBe(caps);
  });

  it('rejects senior/lead/staff titles regardless of a missing minimum', () => {
    for (const seniority of ['SENIOR', 'LEAD', 'STAFF', 'PRINCIPAL'] as const) {
      expect(experienceVerdict(classification({ seniority, minimumYears: null }), 2).eligible).toBe(false);
    }
  });

  it('trusts an explicit low minimum over "Senior" in the title', () => {
    const v = experienceVerdict(classification({ seniority: 'SENIOR', minimumYears: 2 }), 2);
    expect(v.eligible).toBe(true);
  });

  it('allows a role with no stated requirement', () => {
    expect(experienceVerdict(classification({ minimumYears: null }), 2).eligible).toBe(true);
  });

  it('rejects an internship as below a 2-year engineer — floor, not ceiling', () => {
    const v = experienceVerdict(classification({ seniority: 'INTERN', minimumYears: null }), 2);
    expect(v.eligible).toBe(false);
    expect(v.belowLevel).toBe(true);
    expect(v.reason).toMatch(/internship/i);
  });

  it('still admits an internship for someone with no experience yet', () => {
    expect(experienceVerdict(classification({ seniority: 'INTERN', minimumYears: null }), 0).eligible).toBe(
      true,
    );
  });

  it('an intern role is excluded, not sent to review', () => {
    const e = eligibility(
      classification({
        seniority: 'INTERN',
        roleFamily: 'FULL_STACK',
        minimumYears: null,
        developmentConfidence: 90,
        codingIntensity: 'PRIMARY',
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(false);
    expect(e.code).toBe('TARGET_ROLE_BELOW_LEVEL');
  });
});

describe('eligibility — the hard gate, from the nine false recommendations', () => {
  it('1. Razorpay "Full Stack Builder": technical PM, 3-6y, no stack — never APPLY', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'PRODUCT_MANAGEMENT',
        roleFamily: 'PRODUCT_MANAGEMENT',
        codingIntensity: 'SUBSTANTIAL',
        developmentConfidence: 40,
        seniority: 'MID',
        minimumYears: 3,
        maximumYears: 6,
        nonDevelopmentEvidence: ['technical PM', 'product sense', 'should be able to read code'],
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.fit).toBe('NON_TARGET');
    expect(e.roleRelevance).toBeLessThan(30);
  });

  it('2. Paytm "Analytics and Tag Manager Implementation Specialist" — marketing', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'MARKETING_GROWTH',
        roleFamily: 'DIGITAL_MARKETING',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 25,
        minimumYears: null,
        nonDevelopmentEvidence: ['join our digital marketing team', 'Google Tag Manager'],
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(false);
    expect(e.reason).toMatch(/marketing growth/);
  });

  it('3. AbhiBus "Associate Product Manager" — product', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'PRODUCT_MANAGEMENT',
        roleFamily: 'PRODUCT_MANAGEMENT',
        codingIntensity: 'NONE',
        developmentConfidence: 5,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });

  it('4. Webito "QA Analyst" — QA', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'QA_TEST_ENGINEERING',
        roleFamily: 'MANUAL_QA',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 30,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });

  it('5. PhonePe "Service Delivery Engineer, SRE" — operations', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'DEVOPS_SRE',
        roleFamily: 'DEVOPS_SRE',
        codingIntensity: 'SUBSTANTIAL',
        developmentConfidence: 60,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.fit).toBe('NON_TARGET');
  });

  it('6. PhonePe "Software Engineer, Android" — real dev, wrong stack', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'SOFTWARE_ENGINEERING',
        roleFamily: 'NATIVE_ANDROID',
        codingIntensity: 'PRIMARY',
        developmentConfidence: 95,
      }),
      SUYASH,
    );
    // Genuine software engineering. Still not this user's family.
    expect(e.eligible).toBe(false);
    expect(e.fit).toBe('NON_TARGET');
    // And say so honestly — never "building software is not the core responsibility".
    expect(e.code).toBe('DEVELOPMENT_WRONG_SPECIALIZATION');
    expect(e.reason).toBe('genuine native android role, but outside your Node.js/MERN/full-stack targets');
  });

  it('7. Groww "Intern - Growth (AI & MarTech)" — marketing', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'MARKETING_GROWTH',
        roleFamily: 'DIGITAL_MARKETING',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 30,
        seniority: 'INTERN',
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });

  it('8. Paytm "Business Analyst" — SQL and Power BI', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'BUSINESS_ANALYTICS',
        roleFamily: 'BUSINESS_ANALYTICS',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 20,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });
});

describe('eligibility — positive controls must survive the gate', () => {
  it('Full Stack Developer, React + Node.js', () => {
    expect(eligibility(classification(), SUYASH).eligible).toBe(true);
  });

  it('Backend Engineer, Node.js + REST + PostgreSQL', () => {
    const e = eligibility(classification({ roleFamily: 'BACKEND', minimumYears: 1 }), SUYASH);
    expect(e.eligible).toBe(true);
    expect(e.fit).toBe('TARGET');
  });

  it('SDE I building web services in JavaScript', () => {
    const e = eligibility(classification({ roleFamily: 'SDE', seniority: 'JUNIOR', minimumYears: 0 }), SUYASH);
    expect(e.eligible).toBe(true);
  });

  it('Product Engineer who primarily builds React and Node applications', () => {
    const e = eligibility(
      classification({ roleFamily: 'APPLICATION_ENGINEERING', codingIntensity: 'PRIMARY', developmentConfidence: 90 }),
      SUYASH,
    );
    expect(e.eligible).toBe(true);
    expect(e.fit).toBe('ADJACENT');
  });

  it('a 3-year requirement is eligible but can never auto-APPLY', () => {
    const e = eligibility(classification({ minimumYears: 3 }), SUYASH);
    expect(e.eligible).toBe(true);
    expect(e.capsAtConsider).toBe(true);
  });
});

describe('eligibility — ambiguous roles go to review, never to APPLY', () => {
  it('Solutions Engineer that builds production integrations', () => {
    const e = eligibility(
      classification({
        roleFamily: 'SOLUTIONS_ENGINEERING',
        codingIntensity: 'PRIMARY',
        developmentConfidence: 85,
        developmentEvidence: ['builds production integrations', 'writes Node.js services'],
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(true);
    expect(e.fit).toBe('ADJACENT');
  });

  it('Solutions Engineer that demos products for sales', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'SALES_PRE_SALES',
        roleFamily: 'SALES',
        codingIntensity: 'INCIDENTAL',
        developmentConfidence: 15,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(false);
  });

  it('an adjacent family with merely substantial coding needs a human look', () => {
    const e = eligibility(
      classification({
        roleFamily: 'INTEGRATION_ENGINEERING',
        codingIntensity: 'SUBSTANTIAL',
        developmentConfidence: 85,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(true);
  });

  // Real JD, Deepgram: adjacent family, 60% confidence — but SENIOR. An
  // unreachable role must not consume review attention.
  it('a senior ambiguous role is rejected outright, not sent to review', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'IMPLEMENTATION_SERVICES',
        roleFamily: 'SOLUTIONS_ENGINEERING',
        codingIntensity: 'SUBSTANTIAL',
        developmentConfidence: 60,
        seniority: 'SENIOR',
        minimumYears: null,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(false);
    expect(e.reason).toMatch(/senior role/);
  });

  // Real JD, "Member of Technical Staff, AI Reliability": SRE work, coded daily.
  it('names an SRE role as engineering outside the target families', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'DEVOPS_SRE',
        roleFamily: 'DEVOPS_SRE',
        codingIntensity: 'SUBSTANTIAL',
        developmentConfidence: 85,
        seniority: 'MID',
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.code).toBe('DEVELOPMENT_WRONG_SPECIALIZATION');
    expect(e.reason).toBe('genuine devops sre role, but outside your Node.js/MERN/full-stack targets');
  });

  it('an AMBIGUOUS classification never becomes eligible', () => {
    const e = eligibility(
      classification({ primaryFunction: 'AMBIGUOUS', roleFamily: 'AMBIGUOUS', developmentConfidence: 90 }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(true);
    expect(e.fit).toBe('AMBIGUOUS');
  });

  it('low development confidence sends a target role to review, not to APPLY', () => {
    const e = eligibility(classification({ developmentConfidence: 55 }), SUYASH);
    expect(e.eligible).toBe(false);
    expect(e.needsReview).toBe(true);
  });

  it('Engineering Manager with no hands-on coding', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'PROJECT_PROGRAM_MANAGEMENT',
        roleFamily: 'ENGINEERING_MANAGEMENT',
        codingIntensity: 'INCIDENTAL',
        developmentConfidence: 20,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });

  it('React Native: genuine development, adjacent family, still gated on stack', () => {
    const e = eligibility(
      classification({ roleFamily: 'REACT', codingIntensity: 'PRIMARY', developmentConfidence: 90 }),
      SUYASH,
    );
    expect(e.fit).toBe('ADJACENT');
    expect(e.eligible).toBe(true); // eligible to be SCORED; stack fit decides the verdict
  });
});

describe('rejection reasons are never collapsed', () => {
  // "Not a development role" said about an Android engineer is a lie, and a
  // user who catches the system lying once stops trusting the true reasons.
  it('gives a distinct code to each kind of refusal', () => {
    const codes = [
      eligibility(classification({ primaryFunction: 'MARKETING_GROWTH', roleFamily: 'DIGITAL_MARKETING', codingIntensity: 'OCCASIONAL', developmentConfidence: 10 }), SUYASH).code,
      eligibility(classification({ roleFamily: 'NATIVE_ANDROID' }), SUYASH).code,
      eligibility(classification({ minimumYears: 6, seniority: 'SENIOR' }), SUYASH).code,
      eligibility(classification({ minimumYears: 3 }), SUYASH).code,
      eligibility(classification(), SUYASH).code,
      eligibility(classification({ developmentConfidence: 55 }), SUYASH).code,
      eligibility(classification({ primaryFunction: 'AMBIGUOUS', roleFamily: 'AMBIGUOUS' }), SUYASH).code,
    ];
    expect(codes).toEqual([
      'NOT_DEVELOPMENT',
      'DEVELOPMENT_WRONG_SPECIALIZATION',
      'TARGET_ROLE_TOO_SENIOR',
      'TARGET_ROLE_EXPERIENCE_STRETCH',
      'TARGET_ROLE_ELIGIBLE',
      'LOW_CONFIDENCE',
      'AMBIGUOUS_NEEDS_REVIEW',
    ]);
  });

  it('data engineering is excluded as a specialization, not denied as development', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'DATA_ENGINEERING',
        roleFamily: 'DATA_ENGINEERING',
        codingIntensity: 'PRIMARY',
        developmentConfidence: 100,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
    expect(e.code).toBe('DEVELOPMENT_WRONG_SPECIALIZATION');
    expect(e.reason).toMatch(/genuine data engineering role/);
  });

  it('states the experience stretch in the user-facing wording', () => {
    const e = eligibility(classification({ minimumYears: 3, maximumYears: 6 }), SUYASH);
    expect(e.reason).toBe(
      'Experience stretch: JD requests 3–6 years; your profile has approximately 2 years',
    );
  });
});

describe('technology names are not substrings of one another', () => {
  // "JavaScript".includes("java") === true. That one character sequence
  // silently zeroed the stack fit of every JavaScript role in production.
  it.each([
    ['JavaScript', 'javascript'],
    ['Java', 'java'],
    ['Core Java', 'java'],
    ['Spring Boot', 'java'],
    ['TypeScript', 'typescript'],
    ['React', 'react'],
    ['React.js', 'react'],
    ['React Native', 'react-native'],
    ['Node.js', 'node'],
    ['NodeJS', 'node'],
    ['Express.js', 'express'],
    ['C', 'c'],
    ['C++', 'cpp'],
    ['C#', 'csharp'],
    ['CSS3', 'css'],
    ['.NET', 'dotnet'],
    ['Go', 'go'],
    ['Golang', 'go'],
    ['SQL', 'sql'],
    ['MySQL', 'mysql'],
    ['PostgreSQL', 'postgres'],
    ['MongoDB', 'mongodb'],
    ['ES6+', 'javascript'],
    ['REST APIs', 'rest'],
  ])('canonicalTech(%s) === %s', (raw, expected) => {
    expect(canonicalTech(raw)).toBe(expected);
  });

  it('never conflates the colliding pairs', () => {
    expect(canonicalTech('Java')).not.toBe(canonicalTech('JavaScript'));
    expect(canonicalTech('React')).not.toBe(canonicalTech('React Native'));
    expect(canonicalTech('C')).not.toBe(canonicalTech('C++'));
    expect(canonicalTech('C')).not.toBe(canonicalTech('C#'));
    expect(canonicalTech('C')).not.toBe(canonicalTech('CSS3'));
    expect(canonicalTech('SQL')).not.toBe(canonicalTech('MySQL'));
    expect(canonicalTech('SQL')).not.toBe(canonicalTech('PostgreSQL'));
  });

  it('ignores ordinary English that happens to contain a technology name', () => {
    expect(canonicalTech('go to market strategy')).toBeNull();
    expect(canonicalTech('express delivery logistics')).toBeNull();
    expect(canonicalTech('internet research')).toBeNull();
    expect(canonicalTech('customer success')).toBeNull();
  });

  it('React earns transferable credit toward React Native, never full credit', () => {
    const rn = classification({ requiredSkills: ['React Native'], specialization: [] });
    const b = specializationBreakdown(rn, ['React.js', 'JavaScript']);
    expect(b.transferable).toEqual([
      {
        skill: 'React Native',
        via: 'React.js',
        note: 'related experience through React.js; no confirmed React Native evidence',
      },
    ]);
    expect(b.strong).toEqual([]);
    expect(b.fit).toBe(50);
  });
});

describe('specializationFit shows its working', () => {
  // The real AbhiBus JD, and Suyash's real confirmed skills.
  const abhibusJd = classification({
    roleFamily: 'FULL_STACK',
    requiredSkills: ['React.js', 'Node.js', 'JavaScript', 'HTML5', 'CSS3', 'MySQL', 'MongoDB', 'Cassandra'],
    specialization: [],
  });
  const myStack = ['JavaScript', 'Node.js', 'Express.js', 'React.js', 'REST APIs', 'MySQL', 'HTML5', 'CSS3', 'AWS'];

  it('names what earned the score and what cost it', () => {
    const b = specializationBreakdown(abhibusJd, myStack);
    expect(b.strong).toEqual(['React.js', 'Node.js', 'JavaScript', 'HTML5', 'CSS3', 'MySQL']);
    expect(b.transferable).toEqual([
      {
        skill: 'MongoDB',
        via: 'MySQL',
        note: 'related experience through MySQL; no confirmed MongoDB evidence',
      },
    ]);
    expect(b.missing).toEqual(['Cassandra']);
    expect(b.fit).toBe(81); // (6 + 0.5) / 8
  });

  it('never presents a transferable technology as a skill the resume has', () => {
    const b = specializationBreakdown(abhibusJd, myStack);
    expect(b.strong).not.toContain('MongoDB');
    expect(b.transferable[0].note).toContain('no confirmed MongoDB evidence');
  });

  it('MySQL does not transfer to Redis — a KV cache is not a relational database', () => {
    const jd = classification({ requiredSkills: ['Redis'], specialization: [] });
    const b = specializationBreakdown(jd, ['MySQL']);
    expect(b.missing).toEqual(['Redis']);
    expect(b.transferable).toEqual([]);
    expect(b.fit).toBe(0);
  });

  it('returns null, not zero, when the JD names no technologies', () => {
    const vague = classification({ requiredSkills: [], specialization: [] });
    expect(specializationBreakdown(vague, myStack).fit).toBeNull();
  });
});

describe('the four dimensions must not be blended', () => {
  // Real production classifications, 2026-07-10.
  const abhibus = classification({
    roleFamily: 'FULL_STACK',
    developmentConfidence: 100,
    requiredSkills: ['React.js', 'Node.js', 'JavaScript', 'HTML5', 'CSS3', 'MySQL', 'MongoDB', 'Cassandra'],
    minimumYears: 3,
    maximumYears: 4,
  });
  const reactNative = classification({
    roleFamily: 'SDE',
    developmentConfidence: 100,
    requiredSkills: ['React Native', 'JavaScript', 'TypeScript', 'ES6+', 'XCode', 'Gradle', 'REST APIs'],
    minimumYears: 3,
    maximumYears: 5,
  });
  const appliedAi = classification({
    roleFamily: 'GENERAL_SOFTWARE_ENGINEERING',
    developmentConfidence: 100,
    requiredSkills: ['Python', 'LLMs', 'Anthropic', 'OpenAI'],
    minimumYears: 1,
    maximumYears: 4,
  });

  it('an exact Node.js + React role is target on every dimension', () => {
    const e = eligibility(abhibus, SUYASH);
    expect(e.fit).toBe('TARGET');
    expect(e.targetRoleFit).toBe(100);
    expect(e.specializationFit).toBeGreaterThanOrEqual(70);
    expect(e.capsAtConsider).toBe(true); // 3y vs 2y
  });

  it('React Native is 100% software and NOT 100% my role', () => {
    const e = eligibility(reactNative, SUYASH);
    expect(e.developmentConfidence).toBe(100);
    // React earns partial credit toward React Native, never full credit; XCode
    // and Gradle are missing outright.
    expect(e.specializationFit).toBeLessThan(60);
    // A neutrally-titled SDE role whose required stack is React Native is mobile.
    expect(e.fit).toBe('ADJACENT');
    expect(e.targetRoleFit).toBeLessThan(100);
  });

  it('an LLM engineering role is software, but not this stack', () => {
    const e = eligibility(appliedAi, SUYASH);
    expect(e.developmentConfidence).toBe(100);
    expect(e.specializationFit).toBe(0);
    expect(e.fit).toBe('ADJACENT');
  });
});

describe('actionFor — what to DO, not what the system concluded', () => {
  const base = { verdict: 'CONSIDER' as const, fit: 'TARGET' as TargetFit, capsAtConsider: true };

  it('a one-year stretch on the exact role and stack is WORTH_APPLYING', () => {
    expect(
      actionFor({ ...base, targetRoleFit: 100, specializationFit: 88, resumeFit: 78 }),
    ).toBe('WORTH_APPLYING');
  });

  it('an adjacent specialization is REVIEW_FIRST, not a silent skip', () => {
    expect(
      actionFor({ ...base, fit: 'ADJACENT', targetRoleFit: 71, specializationFit: 57, resumeFit: 55 }),
    ).toBe('REVIEW_FIRST');
  });

  it('a foreign stack is LOW_PRIORITY however good the score', () => {
    expect(
      actionFor({ ...base, fit: 'ADJACENT', targetRoleFit: 65, specializationFit: 0, resumeFit: 65 }),
    ).toBe('LOW_PRIORITY');
  });

  it('APPLY is APPLY_NOW; SKIP is SKIP; NEEDS_REVIEW is REVIEW_FIRST', () => {
    const args = { targetRoleFit: 100, specializationFit: 90, resumeFit: 80, fit: 'TARGET' as TargetFit, capsAtConsider: false };
    expect(actionFor({ ...args, verdict: 'APPLY' })).toBe('APPLY_NOW');
    expect(actionFor({ ...args, verdict: 'SKIP' })).toBe('SKIP');
    expect(actionFor({ ...args, verdict: 'NEEDS_REVIEW' })).toBe('REVIEW_FIRST');
  });

  describe('a CONSIDER held by the skill check (C3a) is never WORTH_APPLYING', () => {
    const strong = { targetRoleFit: 100, specializationFit: 88, resumeFit: 78 };

    it.each([true, false])(
      'the one-year stretch, capsAtConsider %s',
      (capsAtConsider) => {
        const args = { ...base, ...strong, capsAtConsider };
        expect(actionFor(args)).toBe('WORTH_APPLYING');
        expect(actionFor({ ...args, skillHold: true })).toBe('REVIEW_FIRST');
        expect(actionFor({ ...args, skillHold: false })).toBe('WORTH_APPLYING');
      },
    );

    it('it only ever lowers the label', () => {
      const low = {
        ...base,
        fit: 'ADJACENT' as TargetFit,
        targetRoleFit: 65,
        specializationFit: 0,
        resumeFit: 65,
      };
      expect(actionFor({ ...low, skillHold: true })).toBe('LOW_PRIORITY');
      const adjacent = {
        ...base,
        fit: 'ADJACENT' as TargetFit,
        targetRoleFit: 71,
        specializationFit: 57,
        resumeFit: 55,
      };
      expect(actionFor({ ...adjacent, skillHold: true })).toBe('REVIEW_FIRST');
      for (const verdict of ['APPLY', 'SKIP', 'NEEDS_REVIEW'] as const)
        expect(
          actionFor({ ...base, ...strong, verdict, skillHold: true }),
        ).toBe(actionFor({ ...base, ...strong, verdict }));
    });
  });
});

describe('Needs Review holds genuine uncertainty, not obvious non-development', () => {
  it('a zero-coding, zero-confidence AMBIGUOUS job is rejected, not queued', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'AMBIGUOUS',
        roleFamily: 'AMBIGUOUS',
        codingIntensity: 'NONE',
        developmentConfidence: 0,
      }),
      SUYASH,
    );
    expect(e.needsReview).toBe(false);
    expect(e.code).toBe('NOT_DEVELOPMENT');
  });

  it('an ambiguous job with some development signal still goes to review', () => {
    const e = eligibility(
      classification({
        primaryFunction: 'AMBIGUOUS',
        roleFamily: 'AMBIGUOUS',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 45,
      }),
      SUYASH,
    );
    expect(e.needsReview).toBe(true);
  });
});

describe('the invariant that was violated in production', () => {
  it('freshness and resume match cannot rescue an ineligible role', () => {
    // Paytm Tag Manager: resumeMatch 65, freshness 100, opportunityScore 77 → APPLY.
    // Eligibility runs before any of those weights and does not see them.
    const e = eligibility(
      classification({
        primaryFunction: 'MARKETING_GROWTH',
        roleFamily: 'DIGITAL_MARKETING',
        codingIntensity: 'OCCASIONAL',
        developmentConfidence: 25,
      }),
      SUYASH,
    );
    expect(e.eligible).toBe(false);
  });
});

/**
 * THE EVIDENCE GATE (2026-08-23).
 *
 * Measured: 880 jobs with a ZERO-LENGTH description were refused
 * NOT_DEVELOPMENT with the reason "no coding responsibility stated" — a
 * confident claim about a role nobody read. Lever ships 73% of postings with
 * no body, Breezy 100%, so 6,907 ACTIVE jobs were being judged blind.
 *
 * With no description the classifier returns codingIntensity NONE and
 * developmentConfidence 0. Every branch of eligibility() treats those as
 * findings. They are not findings; they are the absence of input.
 */
describe('a classification made from no description is not a finding', () => {
  /** What the classifier returns when handed nothing: all-zero signals. */
  const emptyRead = classification({
    primaryFunction: 'OTHER',
    roleFamily: 'OTHER',
    codingIntensity: 'NONE',
    developmentConfidence: 0,
    requiredSkills: [],
    developmentEvidence: [],
    classificationReason: 'no description provided',
  });

  it('refuses to call an unread posting NOT_DEVELOPMENT', () => {
    const e = eligibility(emptyRead, SUYASH, { descriptionLength: 0 });
    expect(e.code).toBe('INSUFFICIENT_EVIDENCE');
    expect(e.code).not.toBe('NOT_DEVELOPMENT');
    expect(e.eligible).toBe(false);
  });

  it('says so in the reason — never "not a software development role"', () => {
    const e = eligibility(emptyRead, SUYASH, { descriptionLength: 0 });
    expect(e.reason).toMatch(/description/i);
    expect(e.reason).not.toMatch(/not a software development role/i);
  });

  it('does NOT route to Needs Review', () => {
    // 6,907 such rows exist. Sending them to review turns it into a second
    // inbox — exactly what the !builds branch comment warns against.
    expect(eligibility(emptyRead, SUYASH, { descriptionLength: 0 }).needsReview).toBe(false);
  });

  it('fires on a stub description too, not only on empty', () => {
    expect(eligibility(emptyRead, SUYASH, { descriptionLength: 42 }).code).toBe(
      'INSUFFICIENT_EVIDENCE',
    );
  });

  it('does NOT fire once a real description exists', () => {
    // A genuine sales role with a real description must still be refused
    // NOT_DEVELOPMENT — the guard must not become a blanket amnesty.
    const realSalesRole = classification({
      primaryFunction: 'SALES_PRE_SALES',
      roleFamily: 'OTHER',
      codingIntensity: 'NONE',
      developmentConfidence: 5,
      requiredSkills: [],
      developmentEvidence: [],
    });
    const e = eligibility(realSalesRole, SUYASH, { descriptionLength: 4000 });
    expect(e.code).not.toBe('INSUFFICIENT_EVIDENCE');
    expect(e.eligible).toBe(false);
  });

  it('a well-described matching role is still eligible', () => {
    const e = eligibility(classification(), SUYASH, { descriptionLength: 3000 });
    expect(e.eligible).toBe(true);
    expect(e.code).not.toBe('INSUFFICIENT_EVIDENCE');
  });

  it('omitting evidence preserves the old behaviour for existing callers', () => {
    // backfill/shadow-report call eligibility() without evidence. They must
    // keep working rather than silently flipping every verdict.
    expect(eligibility(classification(), SUYASH).eligible).toBe(true);
  });
});
