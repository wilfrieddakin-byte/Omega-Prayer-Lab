const AGE_RANGES = [
  { value: 'under_18', label: 'Under 18' },
  { value: '18_24', label: '18–24' },
  { value: '25_34', label: '25–34' },
  { value: '35_44', label: '35–44' },
  { value: '45_54', label: '45–54' },
  { value: '55_64', label: '55–64' },
  { value: '65_plus', label: '65 and over' },
  { value: 'prefer_not_to_say', label: 'Prefer not to say' },
];

const AGE_RANGE_ERROR = `ageRange must be one of: ${AGE_RANGES.map((x) => x.value).join(', ')}`;
const NOT_PROVIDED = { value: 'not_provided', label: 'Not provided' };

function validateAgeRange(value) {
  if (!AGE_RANGES.some((range) => range.value === value)) {
    const { bad } = require('./util');
    throw bad(AGE_RANGE_ERROR);
  }
  return value;
}

module.exports = { AGE_RANGES, AGE_RANGE_ERROR, NOT_PROVIDED, validateAgeRange };
