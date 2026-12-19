import assert from 'node:assert/strict';
import { test } from 'node:test';
import { employeeDepartmentOptions } from '../src/app/lib/employee-departments.mjs';
import {
  filterTeamDirectory,
  getTeamRoleFilter,
  makeTeamDirectory,
} from '../src/app/employees/team-directory.ts';

const company = { id: 'company-a', name: 'Company A' };
const otherCompany = { id: 'company-b', name: 'Company B, Pvt Ltd' };
const psaProductionId = '0cc2fdf9-b6a6-41fb-bd16-0b122ecb9647';
const pdcProductionId = 'd03c092d-9df5-4387-9a3e-d4e88d4f217c';
const companyProductionId = 'd2a15064-1d90-4a61-928c-981681463cfa';
const employees = [
  {
    id: 'e1',
    name: 'Casey',
    email: 'casey@example.test',
    phone: '+919876543210',
    roles: ['EMPLOYEE'],
    companyName: company.name,
    department: 'Old department',
    organizationAssignments: [
      { departmentId: psaProductionId, departmentName: 'Production', subcategoryName: 'PSA', active: true },
      { departmentId: pdcProductionId, departmentName: 'Production', subcategoryName: 'PDC', active: true },
      { departmentId: companyProductionId, departmentName: 'Production', subcategoryName: null, active: true },
    ],
    active: true,
  },
  {
    id: 's1',
    name: 'Blair',
    email: '',
    phone: '',
    roles: ['SUPERVISOR'],
    companyName: company.name,
    department: 'Dispatch',
    active: true,
  },
];
const admins = [
  {
    id: 'a1',
    name: 'Alex',
    email: 'alex@example.test',
    role: 'ADMIN',
    whatsappNumber: null,
    active: true,
    companies: [company, otherCompany],
  },
  {
    id: 'a2',
    name: 'Other Admin',
    email: 'other@example.test',
    role: 'ADMIN',
    whatsappNumber: null,
    active: true,
    companies: [otherCompany],
  },
];

test('Team merges the selected company’s Admins and staff without duplicating multi-company Admins', () => {
  const team = makeTeamDirectory([{ companyId: company.id, employees }], admins);
  assert.deepEqual(
    team.map(({ id, role }) => [id, role]),
    [
      ['a1', 'ADMIN'],
      ['s1', 'SUPERVISOR'],
      ['e1', 'EMPLOYEE'],
    ],
  );
  assert.deepEqual(team[0].companyNames, ['Company A', 'Company B, Pvt Ltd']);
  assert.deepEqual(team[2].companyNames, ['Company A']);
  assert.deepEqual(team[2].departments, [
    { id: psaProductionId, label: 'PSA · Production' },
    { id: pdcProductionId, label: 'PDC · Production' },
    { id: companyProductionId, label: 'Production' },
  ]);
  assert.deepEqual(team[2].shopNames, ['PSA', 'PDC']);
  assert.deepEqual(team[1].departments, [{ id: 'legacy:Dispatch', label: 'Dispatch' }]);
  assert.deepEqual(team[1].shopNames, []);
  assert.deepEqual(team[0].departments, []);
  assert.deepEqual(team[0].shopNames, []);
});

test('a placement filter uses one department UUID even when other placements share its name', () => {
  const [allPlacements] = employees;
  const pdcPlacement = allPlacements.organizationAssignments[1];
  const candidates = [allPlacements, { ...allPlacements, id: 'e3', organizationAssignments: [pdcPlacement] }];

  assert.deepEqual(candidates.filter((employee) =>
    employeeDepartmentOptions(employee).some(({ id }) => id === psaProductionId),
  ).map(({ id }) => id), ['e1']);
  assert.deepEqual(candidates.filter((employee) =>
    employeeDepartmentOptions(employee).some(({ id }) => id === pdcProductionId),
  ).map(({ id }) => id), ['e1', 'e3']);
});

test('role filters combine with search and restrict which fields a viewer can search', () => {
  const team = makeTeamDirectory([{ companyId: company.id, employees }], admins);
  assert.deepEqual(
    filterTeamDirectory(team, 'ADMIN', 'ALEX@', true).map(({ id }) => id),
    ['a1'],
  );
  assert.deepEqual(filterTeamDirectory(team, 'SUPERVISOR', 'alex', true), []);
  assert.deepEqual(
    filterTeamDirectory(team, 'EMPLOYEE', '987654', true).map(({ id }) => id),
    ['e1'],
  );
  assert.deepEqual(filterTeamDirectory(team, null, 'casey@', false), []);
  assert.equal(getTeamRoleFilter('admin'), 'ADMIN');
  assert.equal(getTeamRoleFilter('owner'), null);
});

test('all-company directory preserves each staff placement and lists a shared Admin once', () => {
  const shared = { ...employees[0], id: 'e2', companyName: otherCompany.name };
  const members = makeTeamDirectory([
    { companyId: company.id, employees },
    { companyId: otherCompany.id, employees: [shared] },
  ], admins);
  assert.equal(members.filter(({ id }) => id === 'a1').length, 1);
  assert.equal(members.filter(({ id }) => id === 'a2').length, 1);
  assert.deepEqual(
    members.filter(({ name }) => name === shared.name)
      .map(({ id, companyId }) => [id, companyId]),
    [['e1', company.id], ['e2', otherCompany.id]],
  );
});
