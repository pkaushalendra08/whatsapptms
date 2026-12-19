import type { Employee } from '../dashboard/types';
import type { Role } from '../lib/roles.mjs';
import { employeeDepartmentOptions } from '../lib/employee-departments.mjs';

export const teamRoles = [
  {
    value: 'ADMIN',
    label: 'Admin',
    href: '/employees/new?role=admin',
    badge: 'border-violet-200 bg-violet-100 text-violet-900',
  },
  {
    value: 'SUPERVISOR',
    label: 'Supervisor',
    href: '/employees/new?role=supervisor',
    badge: 'border-sky-200 bg-sky-100 text-sky-900',
  },
  {
    value: 'EMPLOYEE',
    label: 'Employee',
    href: '/employees/new?role=employee',
    badge: 'border-amber-200 bg-amber-100 text-amber-900',
  },
] as const;

export function getTeamRoleFilter(value: string | null) {
  return (
    teamRoles.find((role) => role.value.toLowerCase() === value)?.value ?? null
  );
}

export function teamDirectoryHref(company?: string, role?: Role) {
  const params = new URLSearchParams();
  if (company) params.set('company', company);
  if (role) params.set('role', role.toLowerCase());
  return '/employees' + (params.size ? '?' + params.toString() : '');
}

export type AdminAccount = {
  id: string;
  name: string;
  email: string;
  whatsappNumber: string | null;
  whatsappVerified?: boolean;
  role: 'ADMIN';
  active: boolean;
  companies: { id: string; name: string }[];
};

export type TeamMember = {
  id: string;
  companyId: string | null;
  name: string;
  email: string;
  phone: string;
  whatsappVerified?: boolean | null;
  companyNames: string[];
  departments: ReturnType<typeof employeeDepartmentOptions>;
  shopNames: string[];
  role: Role;
  active: boolean;
};

export function makeTeamDirectory(
  rosters: { companyId: string; employees: Employee[] }[],
  admins: AdminAccount[],
): TeamMember[] {
  const companyIds = new Set(rosters.map(({ companyId }) => companyId));
  const members: TeamMember[] = rosters.flatMap(({ companyId, employees }) =>
    employees.map((employee) => ({
      id: employee.id,
      companyId,
      name: employee.name,
      email: employee.email,
      phone: employee.phone,
      whatsappVerified: employee.whatsappVerified,
      companyNames: [employee.companyName],
      departments: employeeDepartmentOptions(employee, { showCompanyLevel: false }),
      shopNames: [
        ...new Set(
          employee.organizationAssignments?.flatMap(({ subcategoryName }) =>
            subcategoryName ? [subcategoryName] : [],
          ),
        ),
      ],
      active: employee.active,
      role: employee.roles.includes('SUPERVISOR') ? 'SUPERVISOR' : 'EMPLOYEE',
    })),
  );
  for (const admin of admins) {
    if (!admin.companies.some(({ id }) => companyIds.has(id))) continue;
    members.push({
      id: admin.id,
      companyId: null,
      name: admin.name,
      email: admin.email,
      phone: admin.whatsappNumber ?? '',
      whatsappVerified: admin.whatsappVerified,
      companyNames: admin.companies.map(({ name }) => name),
      departments: [],
      shopNames: [],
      role: 'ADMIN',
      active: admin.active,
    });
  }
  return members.sort(
    (left, right) =>
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
}

export function filterTeamDirectory(
  members: TeamMember[],
  role: Role | null,
  search: string,
  includeContactDetails: boolean,
) {
  const query = search.trim().toLowerCase();
  return members.filter((member) => {
    if (role && member.role !== role) return false;
    const searchable = includeContactDetails
      ? [member.name, member.email, member.phone].join(' ')
      : member.name;
    return searchable.toLowerCase().includes(query);
  });
}
