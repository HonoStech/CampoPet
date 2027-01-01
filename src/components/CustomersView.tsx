import React, { useEffect, useRef, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  Download,
  MapPin,
  PawPrint,
  Plus,
  Search,
  ShieldAlert,
  Tractor,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { refreshProblem } from '../lib/afterSave.ts';
import { anonymizedCustomer, anonymizeWarning, eraseAll, MAX_BATCH_DELETES, withoutErased } from '../lib/customerPrivacy.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { db } from '../lib/firebase.ts';
import { formatDocument } from '../lib/fiscalIdentifiers.ts';
import { can } from '../lib/permissions.ts';
import { trackedGetDocs } from '../lib/queryMetrics.ts';
import {
  formatBRL,
  formatDateBR,
  lookupCep,
  makeSafeId,
  textFilter,
  todayIsoDate,
  validateCpfOrCnpjFormat,
} from '../lib/utils.ts';
import type {
  AnimalSize,
  Customer,
  CustomerAnimal,
  PersonType,
  RuralProperty,
  UserRole,
} from '../types/domain.ts';
import { customerWords } from './SearchPicker.tsx';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';
import { usePrivacy } from './Privacy.tsx';

interface CustomersViewProps {
  storeId: string;
  customers: Customer[];
  effectiveRole: UserRole;
  readOnly?: boolean;
  onRefresh: () => Promise<void>;
}

const EMPTY_CUSTOMER_FORM = {
  name: '',
  personType: 'PF' as PersonType,
  document: '',
  stateRegistration: '',
  whatsapp: '',
  email: '',
  cep: '',
  street: '',
  number: '',
  complement: '',
  neighborhood: '',
  city: '',
  state: '',
  ruralReference: '',
  marketingConsent: false,
  consentDate: '',
  consentOrigin: 'Cadastro no balcão',
  creditLimit: 0,
  notes: '',
};

const EMPTY_ANIMAL_FORM = {
  name: '',
  species: 'Cão',
  breed: '',
  size: 'medio' as AnimalSize,
  weightKg: 12,
  ageText: '',
  dailyFeedGrams: 250,
  lastVaccineName: '',
  nextVaccineDate: '',
  lastDewormerName: '',
  nextDewormerDate: '',
  notes: '',
};

const EMPTY_PROPERTY_FORM = {
  propertyName: '',
  city: '',
  reference: '',
  species: 'Bovinos de corte',
  headCount: 10,
  notes: '',
};

export const CustomersView: React.FC<CustomersViewProps> = ({
  storeId,
  customers,
  effectiveRole,
  readOnly = false,
  onRefresh,
}) => {
  const privacy = usePrivacy();
  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState<'ALL' | PersonType>('ALL');
  const [shownCount, setShownCount] = useState(LIST_STEP);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [animals, setAnimals] = useState<CustomerAnimal[]>([]);
  const [properties, setProperties] = useState<RuralProperty[]>([]);
  const [loadingDetails, setLoadingDetails] = useState(false);
  /** Cliente a que os animais e as propriedades na tela pertencem; vazio durante a carga e se ela falhar. */
  const [detailsOf, setDetailsOf] = useState('');
  const detailsReqIdRef = useRef(0);
  const selectedIdRef = useRef('');
  const [notice, setNotice] = useState('');

  const [showCustomerModal, setShowCustomerModal] = useState(false);
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [customerForm, setCustomerForm] = useState(EMPTY_CUSTOMER_FORM);
  const [cepLoading, setCepLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [showAnimalForm, setShowAnimalForm] = useState(false);
  const [animalForm, setAnimalForm] = useState(EMPTY_ANIMAL_FORM);

  const [showPropertyForm, setShowPropertyForm] = useState(false);
  const [propertyForm, setPropertyForm] = useState(EMPTY_PROPERTY_FORM);

  const canManageCreditAndLgpd = can(effectiveRole, 'customers');

  const matches = textFilter(searchTerm);
  const filteredCustomers = customers.filter(
    (c) => (filterType === 'ALL' || c.personType === filterType) && matches(...customerWords(c)),
  );

  const loadCustomerDetails = async (customer: Customer) => {
    const reqId = ++detailsReqIdRef.current;
    setDetailError(null);
    setDetailsOf('');
    setAnimals([]);
    setProperties([]);
    if (selectedIdRef.current !== customer.id) {
      setNotice('');
      setAnimalForm(EMPTY_ANIMAL_FORM);
      setPropertyForm(EMPTY_PROPERTY_FORM);
      setShowAnimalForm(false);
      setShowPropertyForm(false);
    }
    selectedIdRef.current = customer.id;
    setSelectedCustomer(customer);
    setLoadingDetails(true);
    try {
      const [animalsSnap, propsSnap] = await Promise.all([
        trackedGetDocs(
          query(
            collection(db, 'stores', storeId, 'customers', customer.id, 'animals'),
            orderBy('name'),
            limit(50),
          ),
          {
            module: 'CustomersView',
            logicalPath: 'stores/{storeId}/customers/{id}/animals',
          },
        ),
        trackedGetDocs(
          query(
            collection(db, 'stores', storeId, 'customers', customer.id, 'ruralProperties'),
            orderBy('propertyName'),
            limit(50),
          ),
          {
            module: 'CustomersView',
            logicalPath: 'stores/{storeId}/customers/{id}/ruralProperties',
          },
        ),
      ]);
      if (detailsReqIdRef.current !== reqId) return;
      setAnimals(
        animalsSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as CustomerAnimal,
        ),
      );
      setProperties(
        propsSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as RuralProperty,
        ),
      );
      setDetailsOf(customer.id);
    } catch (err) {
      if (detailsReqIdRef.current !== reqId) return;
      setDetailError(`Animais e propriedades não foram carregados: ${classifyError(err).userMessage}`);
    } finally {
      if (detailsReqIdRef.current === reqId) {
        setLoadingDetails(false);
      }
    }
  };

  useEffect(() => {
    if (selectedCustomer) {
      const updated = customers.find((c) => c.id === selectedCustomer.id);
      if (updated) {
        setSelectedCustomer(updated);
      }
    }
  }, [customers, selectedCustomer]);

  const openNewCustomer = () => {
    setEditingCustomerId(null);
    setCustomerForm(EMPTY_CUSTOMER_FORM);
    setFormError(null);
    setShowCustomerModal(true);
  };

  const openEditCustomer = (c: Customer) => {
    setEditingCustomerId(c.id);
    setCustomerForm({
      name: c.name,
      personType: c.personType,
      document: c.document,
      stateRegistration: c.stateRegistration,
      whatsapp: c.whatsapp,
      email: c.email,
      cep: c.cep,
      street: c.street,
      number: c.number,
      complement: c.complement,
      neighborhood: c.neighborhood,
      city: c.city,
      state: c.state,
      ruralReference: c.ruralReference,
      marketingConsent: c.marketingConsent,
      consentDate: c.consentDate,
      consentOrigin: c.consentOrigin || 'Cadastro no balcão',
      creditLimit: c.creditLimit,
      notes: c.notes,
    });
    setFormError(null);
    setShowCustomerModal(true);
  };

  const handleLookupCep = async () => {
    setCepLoading(true);
    setFormError(null);
    try {
      const res = await lookupCep(customerForm.cep);
      setCustomerForm((prev) => ({
        ...prev,
        street: res.street || prev.street,
        neighborhood: res.neighborhood || prev.neighborhood,
        city: res.city || prev.city,
        state: res.state || prev.state,
      }));
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Falha ao consultar CEP.',
      );
    } finally {
      setCepLoading(false);
    }
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (customerForm.name.trim().length < 2) {
      setFormError('Informe o nome completo do cliente.');
      return;
    }
    if (customerForm.whatsapp.replace(/\D/g, '').length < 8) {
      setFormError('Informe um número de WhatsApp válido com DDD.');
      return;
    }
    if (!validateCpfOrCnpjFormat(customerForm.document)) {
      setFormError('CPF deve ter 11 dígitos ou CNPJ 14 dígitos.');
      return;
    }

    setSaving(true);
    try {
      const consentDate = customerForm.marketingConsent
        ? customerForm.consentDate || todayIsoDate()
        : '';

      if (editingCustomerId) {
        const ref = doc(db, 'stores', storeId, 'customers', editingCustomerId);
        if (canManageCreditAndLgpd) {
          await updateDoc(ref, {
            name: customerForm.name.trim().slice(0, 140),
            personType: customerForm.personType,
            document: customerForm.document.trim().slice(0, 20),
            stateRegistration: customerForm.stateRegistration.trim().slice(0, 30),
            whatsapp: customerForm.whatsapp.trim().slice(0, 25),
            email: customerForm.email.trim().slice(0, 160),
            cep: customerForm.cep.trim().slice(0, 12),
            street: customerForm.street.trim().slice(0, 160),
            number: customerForm.number.trim().slice(0, 20),
            complement: customerForm.complement.trim().slice(0, 80),
            neighborhood: customerForm.neighborhood.trim().slice(0, 80),
            city: customerForm.city.trim().slice(0, 80),
            state: customerForm.state.trim().toUpperCase().slice(0, 4),
            ruralReference: customerForm.ruralReference.trim().slice(0, 240),
            marketingConsent: customerForm.marketingConsent,
            consentDate,
            consentOrigin: customerForm.marketingConsent
              ? customerForm.consentOrigin.trim().slice(0, 60)
              : '',
            creditLimit: Math.max(0, Number(customerForm.creditLimit) || 0),
            notes: customerForm.notes.trim().slice(0, 500),
            updatedAt: serverTimestamp(),
          });
        } else {
          // Vendedor/Caixa atualiza somente campos permitidos nas regras
          await updateDoc(ref, {
            name: customerForm.name.trim().slice(0, 140),
            whatsapp: customerForm.whatsapp.trim().slice(0, 25),
            email: customerForm.email.trim().slice(0, 160),
            cep: customerForm.cep.trim().slice(0, 12),
            street: customerForm.street.trim().slice(0, 160),
            number: customerForm.number.trim().slice(0, 20),
            complement: customerForm.complement.trim().slice(0, 80),
            neighborhood: customerForm.neighborhood.trim().slice(0, 80),
            city: customerForm.city.trim().slice(0, 80),
            state: customerForm.state.trim().toUpperCase().slice(0, 4),
            ruralReference: customerForm.ruralReference.trim().slice(0, 240),
            marketingConsent: customerForm.marketingConsent,
            consentDate,
            consentOrigin: customerForm.marketingConsent
              ? customerForm.consentOrigin.trim().slice(0, 60)
              : '',
            notes: customerForm.notes.trim().slice(0, 500),
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        const id = makeSafeId('cust');
        await setDoc(doc(db, 'stores', storeId, 'customers', id), {
          name: customerForm.name.trim().slice(0, 140),
          personType: customerForm.personType,
          document: customerForm.document.trim().slice(0, 20),
          stateRegistration: customerForm.stateRegistration.trim().slice(0, 30),
          whatsapp: customerForm.whatsapp.trim().slice(0, 25),
          email: customerForm.email.trim().slice(0, 160),
          cep: customerForm.cep.trim().slice(0, 12),
          street: customerForm.street.trim().slice(0, 160),
          number: customerForm.number.trim().slice(0, 20),
          complement: customerForm.complement.trim().slice(0, 80),
          neighborhood: customerForm.neighborhood.trim().slice(0, 80),
          city: customerForm.city.trim().slice(0, 80),
          state: customerForm.state.trim().toUpperCase().slice(0, 4),
          ruralReference: customerForm.ruralReference.trim().slice(0, 240),
          marketingConsent: customerForm.marketingConsent,
          consentDate,
          consentOrigin: customerForm.marketingConsent
            ? customerForm.consentOrigin.trim().slice(0, 60)
            : '',
          totalSpent: 0,
          orderCount: 0,
          avgTicket: 0,
          lastPurchaseAt: '',
          creditLimit: canManageCreditAndLgpd
            ? Math.max(0, Number(customerForm.creditLimit) || 0)
            : 0,
          creditBalance: 0,
          notes: customerForm.notes.trim().slice(0, 500),
          anonymized: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      setShowCustomerModal(false);
      setNotice(`Cadastro de ${customerForm.name.trim()} salvo.${await refreshProblem(onRefresh)}`);
    } catch (err) {
      setFormError(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleAddAnimal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer || !animalForm.name.trim()) return;
    setSaving(true);
    try {
      const animalId = makeSafeId('pet');
      await setDoc(
        doc(db, 'stores', storeId, 'customers', selectedCustomer.id, 'animals', animalId),
        {
          customerId: selectedCustomer.id,
          name: animalForm.name.trim().slice(0, 80),
          species: animalForm.species.trim().slice(0, 40),
          breed: animalForm.breed.trim().slice(0, 60),
          size: animalForm.size,
          weightKg: Math.max(0, Number(animalForm.weightKg) || 0),
          ageText: animalForm.ageText.trim().slice(0, 40),
          dailyFeedGrams: Math.max(0, Number(animalForm.dailyFeedGrams) || 0),
          lastVaccineName: animalForm.lastVaccineName.trim().slice(0, 80),
          nextVaccineDate: animalForm.nextVaccineDate.slice(0, 10),
          lastDewormerName: animalForm.lastDewormerName.trim().slice(0, 80),
          nextDewormerDate: animalForm.nextDewormerDate.slice(0, 10),
          notes: animalForm.notes.trim().slice(0, 300),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
      );
      setAnimalForm(EMPTY_ANIMAL_FORM);
      setShowAnimalForm(false);
      await loadCustomerDetails(selectedCustomer);
    } catch (err) {
      setDetailError(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAnimal = async (animalId: string) => {
    if (!selectedCustomer || !canManageCreditAndLgpd) return;
    try {
      await deleteDoc(
        doc(db, 'stores', storeId, 'customers', selectedCustomer.id, 'animals', animalId),
      );
      await loadCustomerDetails(selectedCustomer);
    } catch (err) {
      setDetailError(classifyError(err).userMessage);
    }
  };

  const handleAddProperty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer || propertyForm.propertyName.trim().length < 2) return;
    setSaving(true);
    try {
      const propId = makeSafeId('prop');
      await setDoc(
        doc(db, 'stores', storeId, 'customers', selectedCustomer.id, 'ruralProperties', propId),
        {
          customerId: selectedCustomer.id,
          propertyName: propertyForm.propertyName.trim().slice(0, 120),
          city: propertyForm.city.trim().slice(0, 80),
          reference: propertyForm.reference.trim().slice(0, 200),
          species: propertyForm.species.trim().slice(0, 60),
          headCount: Math.max(0, Number(propertyForm.headCount) || 0),
          notes: propertyForm.notes.trim().slice(0, 300),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
      );
      setPropertyForm(EMPTY_PROPERTY_FORM);
      setShowPropertyForm(false);
      await loadCustomerDetails(selectedCustomer);
    } catch (err) {
      setDetailError(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  const handleExportCustomerLgpd = (c: Customer) => {
    if (detailsOf !== c.id) return;
    const payload = {
      exportadoEm: new Date().toISOString(),
      cliente: c,
      animais: animals,
      propriedadesRurais: properties,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lgpd-cliente-${c.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAnonymizeCustomerLgpd = async (c: Customer) => {
    if (!canManageCreditAndLgpd || readOnly || !window.confirm(anonymizeWarning(c))) return;
    setSaving(true);
    setDetailError(null);
    try {
      const customerRef = doc(db, 'stores', storeId, 'customers', c.id);
      const readUpTo = async (name: 'animals' | 'ruralProperties', max: number) =>
        max > 0
          ? (await trackedGetDocs(query(collection(customerRef, name), limit(max)), { module: 'CustomersView', logicalPath: `stores/{storeId}/customers/{id}/${name}` })).docs
          : [];
      await eraseAll(
        async () => {
          const pets = await readUpTo('animals', MAX_BATCH_DELETES);
          return [...pets, ...(await readUpTo('ruralProperties', MAX_BATCH_DELETES - pets.length))];
        },
        async (docs, isLast) => {
          const batch = writeBatch(db);
          for (const { ref } of docs) batch.delete(ref);
          if (isLast) batch.update(customerRef, { ...anonymizedCustomer(c.id), updatedAt: serverTimestamp() });
          await batch.commit();
          setAnimals((prev) => withoutErased(prev, docs));
          setProperties((prev) => withoutErased(prev, docs));
        },
      );
      setNotice(`Dados pessoais do cliente apagados do cadastro.${await refreshProblem(onRefresh)}`);
    } catch (err) {
      setDetailError(classifyError(err).userMessage);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="light-only space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Clientes, Pets e Criação Rural
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Cadastro unificado com busca por CEP, inscrição estadual rural, fichas de animais e consentimento LGPD.
          </p>
        </div>

        {!readOnly && (
          <button
            type="button"
            onClick={openNewCustomer}
            className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-4 py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#964427] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <UserPlus className="h-4 w-4" />
            Novo cliente
          </button>
        )}
      </div>

      {notice && (
        <p role="status" className="rounded-lg border border-[#DFD6BE] bg-[#EBF0DB] px-3.5 py-2.5 text-xs font-medium text-[#2C3618]">
          {notice}
        </p>
      )}

      {/* Filtros */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#687745]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setShownCount(LIST_STEP);
            }}
            placeholder="Buscar por nome, CPF/CNPJ, WhatsApp ou cidade..."
            className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] py-2.5 pl-9 pr-3 text-sm text-[#2C3618] placeholder:text-[#687745] focus:border-[#3D4C20] focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-[#F1EBDB] p-1">
          {[
            { id: 'ALL', label: 'Todos' },
            { id: 'PF', label: 'Pessoa Física' },
            { id: 'PRODUTOR_RURAL', label: 'Produtor Rural' },
            { id: 'PJ', label: 'Empresa' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setFilterType(tab.id as 'ALL' | PersonType);
                setShownCount(LIST_STEP);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                filterType === tab.id
                  ? 'bg-[#FFFDF7] text-[#2C3618] shadow-xs'
                  : 'text-[#4E5C2E] hover:text-[#2C3618]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Grade lista + detalhe */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-7 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-hidden">
          {filteredCustomers.length === 0 ? (
            <div className="p-8 text-center">
              <p className="text-sm font-medium text-[#2C3618]">
                Nenhum cliente encontrado
              </p>
              <p className="mt-1 text-xs text-[#4E5C2E]">
                Ajuste o filtro ou cadastre um novo tutor ou produtor rural.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#DFD6BE] bg-[#FAF6EC] text-xs font-medium text-[#4E5C2E]">
                  <tr>
                    <th className="px-4 py-3">Cliente</th>
                    <th className="px-4 py-3">WhatsApp / Cidade</th>
                    <th className="px-4 py-3 text-right">Total gasto</th>
                    <th className="px-4 py-3 text-right">Saldo a prazo</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DFD6BE]">
                  {filteredCustomers.slice(0, shownCount).map((c) => {
                    const isSelected = selectedCustomer?.id === c.id;
                    return (
                      <tr
                        key={c.id}
                        onClick={() => loadCustomerDetails(c)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-[#EBF0DB]/60' : 'hover:bg-[#FAF6EC]'
                        }`}
                      >
                        <td className="px-4 py-3">
                          <p className="font-medium text-[#2C3618]">{c.name}</p>
                          <p className="text-xs text-[#4E5C2E]">
                            {c.personType === 'PRODUTOR_RURAL'
                              ? `Produtor Rural · IE ${c.stateRegistration || 'Não inf.'}`
                              : c.personType === 'PJ'
                                ? 'Pessoa Jurídica'
                                : 'Pessoa Física'}
                            {' · '}
                            {c.marketingConsent ? 'Aceita WhatsApp' : 'Sem aceite mkt'}
                          </p>
                        </td>
                        <td className="px-4 py-3 text-xs text-[#4E5C2E]">
                          <p className="font-mono tabular-nums text-[#2C3618]">
                            {privacy.phone(c.whatsapp)}
                          </p>
                          <p>
                            {c.city ? `${c.city}/${c.state}` : 'Sem endereço'}
                          </p>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          <p className="font-medium text-[#2C3618]">
                            {formatBRL(c.totalSpent)}
                          </p>
                          <p className="text-xs text-[#4E5C2E]">
                            Ticket {formatBRL(c.avgTicket)}
                          </p>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          <p
                            className={`font-medium ${
                              c.creditBalance > 0
                                ? 'text-[#964427]'
                                : 'text-[#4E5C2E]'
                            }`}
                          >
                            {formatBRL(c.creditBalance)}
                          </p>
                          <p className="text-xs text-[#4E5C2E]">
                            {c.creditLimit > 0 ? `Limite ${formatBRL(c.creditLimit)}` : 'Sem limite definido'}
                          </p>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <ShowMore total={filteredCustomers.length} shown={shownCount} onMore={setShownCount} />
            </div>
          )}
        </div>

        {/* Painel de detalhes do cliente selecionado */}
        <div className="lg:col-span-5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          {!selectedCustomer ? (
            <div className="flex h-full min-h-[280px] flex-col items-center justify-center text-center">
              <PawPrint className="h-7 w-7 text-[#687745]" />
              <p className="mt-3 text-sm font-medium text-[#2C3618]">
                Selecione um cliente na lista
              </p>
              <p className="mt-1 max-w-xs text-xs text-[#4E5C2E]">
                Veja endereço, consentimento LGPD, animais de estimação (vacinas e consumo diário) e propriedades rurais.
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3 border-b border-[#DFD6BE] pb-4">
                <div>
                  <h2 className="text-lg font-bold text-[#2C3618]">
                    {selectedCustomer.name}
                  </h2>
                  <p className="mt-0.5 text-xs text-[#4E5C2E] tabular-nums">
                    Doc: {formatDocument(selectedCustomer.document) || 'Não informado'}
                    {selectedCustomer.lastPurchaseAt
                      ? ` · Última compra: ${formatDateBR(selectedCustomer.lastPurchaseAt)}`
                      : ' · Sem compras ainda'}
                  </p>
                </div>
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => openEditCustomer(selectedCustomer)}
                    className="rounded-lg border border-[#DFD6BE] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
                  >
                    Editar cadastro
                  </button>
                )}
              </div>
              {detailError && (
                <p role="alert" className="rounded-lg border border-[#B55835]/40 bg-[#F8E9DF] px-3.5 py-2.5 text-xs font-medium text-[#964427]">
                  {detailError}
                </p>
              )}

              <div className="space-y-1.5 text-xs text-[#4E5C2E]">
                <p className="flex items-center gap-1.5 text-[#2C3618]">
                  <MapPin className="h-3.5 w-3.5 text-[#3D4C20]" />
                  {selectedCustomer.street
                    ? `${privacy.address(`${selectedCustomer.street}, ${selectedCustomer.number} — ${selectedCustomer.neighborhood}`)}, ${selectedCustomer.city}/${selectedCustomer.state}`
                    : 'Endereço não cadastrado'}
                </p>
                {selectedCustomer.ruralReference && (
                  <p>Referência rural: {privacy.address(selectedCustomer.ruralReference)}</p>
                )}
                <p>
                  Marketing LGPD:{' '}
                  <strong className="text-[#2C3618]">
                    {selectedCustomer.marketingConsent
                      ? `Autorizado em ${formatDateBR(selectedCustomer.consentDate)} (${selectedCustomer.consentOrigin})`
                      : 'Não autorizado para campanhas'}
                  </strong>
                </p>
              </div>

              {/* Animais (Pets) */}
              <div className="border-t border-[#DFD6BE] pt-4">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#2C3618]">
                    <PawPrint className="h-4 w-4 text-[#3D4C20]" />
                    Animais ({animals.length})
                  </h3>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => setShowAnimalForm((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Adicionar pet
                    </button>
                  )}
                </div>

                {showAnimalForm && (
                  <form
                    onSubmit={handleAddAnimal}
                    className="mt-3 space-y-2.5 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3"
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        placeholder="Nome do animal"
                        value={animalForm.name}
                        onChange={(e) =>
                          setAnimalForm({ ...animalForm, name: e.target.value })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        placeholder="Espécie (Cão, Gato...)"
                        value={animalForm.species}
                        onChange={(e) =>
                          setAnimalForm({ ...animalForm, species: e.target.value })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        placeholder="Raça"
                        value={animalForm.breed}
                        onChange={(e) =>
                          setAnimalForm({ ...animalForm, breed: e.target.value })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <select
                        value={animalForm.size}
                        onChange={(e) =>
                          setAnimalForm({
                            ...animalForm,
                            size: e.target.value as AnimalSize,
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      >
                        <option value="pequeno">Porte Pequeno</option>
                        <option value="medio">Porte Médio</option>
                        <option value="grande">Porte Grande</option>
                        <option value="gigante">Porte Gigante</option>
                      </select>
                      <input
                        type="number"
                        step="0.1"
                        placeholder="Peso (kg)"
                        value={animalForm.weightKg}
                        onChange={(e) =>
                          setAnimalForm({
                            ...animalForm,
                            weightKg: Number(e.target.value),
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="number"
                        placeholder="Ração g/dia"
                        value={animalForm.dailyFeedGrams}
                        onChange={(e) =>
                          setAnimalForm({
                            ...animalForm,
                            dailyFeedGrams: Number(e.target.value),
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        placeholder="Última vacina"
                        value={animalForm.lastVaccineName}
                        onChange={(e) =>
                          setAnimalForm({
                            ...animalForm,
                            lastVaccineName: e.target.value,
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="date"
                        title="Próxima vacina"
                        value={animalForm.nextVaccineDate}
                        onChange={(e) =>
                          setAnimalForm({
                            ...animalForm,
                            nextVaccineDate: e.target.value,
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowAnimalForm(false)}
                        className="rounded-md px-3 py-1.5 text-xs text-[#4E5C2E] hover:bg-[#FFFDF7] cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={saving}
                        className="rounded-md bg-[#3D4C20] px-3 py-1.5 text-xs font-medium text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                      >
                        Salvar pet
                      </button>
                    </div>
                  </form>
                )}

                {loadingDetails ? (
                  <p className="mt-2 text-xs text-[#4E5C2E]">Carregando...</p>
                ) : animals.length === 0 && detailsOf === selectedCustomer.id ? (
                  <p className="mt-2 text-xs text-[#4E5C2E]">
                    Nenhum pet cadastrado para este cliente.
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2">
                    {animals.map((a) => (
                      <div
                        key={a.id}
                        className="flex items-start justify-between rounded-lg border border-[#DFD6BE] p-3 text-xs"
                      >
                        <div>
                          <p className="font-semibold text-[#2C3618]">
                            {a.name} · {a.species} {a.breed ? `(${a.breed})` : ''}
                          </p>
                          <p className="mt-0.5 text-[#4E5C2E] tabular-nums">
                            {a.weightKg} kg · Consumo {a.dailyFeedGrams} g/dia
                          </p>
                          {a.nextVaccineDate && (
                            <p className="mt-0.5 text-[#556B2F]">
                              Próx. vacina ({a.lastVaccineName || 'Reforço'}):{' '}
                              {formatDateBR(a.nextVaccineDate)}
                            </p>
                          )}
                        </div>
                        {canManageCreditAndLgpd && (
                          <button
                            type="button"
                            onClick={() => handleDeleteAnimal(a.id)}
                            aria-label="Remover animal"
                            className="p-1 text-[#687745] hover:text-[#964427] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Propriedades Rurais */}
              <div className="border-t border-[#DFD6BE] pt-4">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#2C3618]">
                    <Tractor className="h-4 w-4 text-[#3D4C20]" />
                    Criação rural ({properties.length})
                  </h3>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => setShowPropertyForm((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Adicionar propriedade
                    </button>
                  )}
                </div>

                {showPropertyForm && (
                  <form
                    onSubmit={handleAddProperty}
                    className="mt-3 space-y-2 rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3"
                  >
                    <input
                      type="text"
                      required
                      placeholder="Nome da fazenda / sítio"
                      value={propertyForm.propertyName}
                      onChange={(e) =>
                        setPropertyForm({
                          ...propertyForm,
                          propertyName: e.target.value,
                        })
                      }
                      className="w-full rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Espécies (Bovinos, Aves...)"
                        value={propertyForm.species}
                        onChange={(e) =>
                          setPropertyForm({
                            ...propertyForm,
                            species: e.target.value,
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="number"
                        placeholder="Qtde cabeças"
                        value={propertyForm.headCount}
                        onChange={(e) =>
                          setPropertyForm({
                            ...propertyForm,
                            headCount: Number(e.target.value),
                          })
                        }
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <input
                      type="text"
                      placeholder="Município e ponto de referência"
                      value={propertyForm.reference}
                      onChange={(e) =>
                        setPropertyForm({
                          ...propertyForm,
                          reference: e.target.value,
                        })
                      }
                      className="w-full rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowPropertyForm(false)}
                        className="rounded-md px-3 py-1.5 text-xs text-[#4E5C2E] hover:bg-[#FFFDF7] cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={saving}
                        className="rounded-md bg-[#3D4C20] px-3 py-1.5 text-xs font-medium text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer"
                      >
                        Salvar propriedade
                      </button>
                    </div>
                  </form>
                )}

                {properties.length === 0 && detailsOf === selectedCustomer.id ? (
                  <p className="mt-2 text-xs text-[#4E5C2E]">
                    Nenhuma criação rural vinculada.
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2">
                    {properties.map((pr) => (
                      <div
                        key={pr.id}
                        className="rounded-lg border border-[#DFD6BE] p-3 text-xs"
                      >
                        <p className="font-semibold text-[#2C3618]">
                          {pr.propertyName} · {pr.headCount} cabeças ({pr.species})
                        </p>
                        {pr.reference && (
                          <p className="mt-0.5 text-[#4E5C2E]">{pr.reference}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Acoes LGPD */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DFD6BE] pt-4">
                <button
                  type="button"
                  disabled={detailsOf !== selectedCustomer.id}
                  onClick={() => handleExportCustomerLgpd(selectedCustomer)}
                  className="disabled:opacity-50 inline-flex items-center gap-1.5 rounded-lg border border-[#DFD6BE] px-3 py-1.5 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  Exportar dados (LGPD)
                </button>
                {canManageCreditAndLgpd && !readOnly && !selectedCustomer.anonymized && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleAnonymizeCustomerLgpd(selectedCustomer)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#B55835]/40 px-3 py-1.5 text-xs font-medium text-[#964427] hover:bg-[#F8E9DF] cursor-pointer"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" />
                    Anonimizar (LGPD)
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modal Novo / Editar Cliente */}
      {showCustomerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6 my-8">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3.5">
              <h2 className="text-lg font-bold text-[#2C3618]">
                {editingCustomerId ? 'Editar cliente' : 'Novo cliente'}
              </h2>
              <button
                type="button"
                onClick={() => setShowCustomerModal(false)}
                className="rounded-lg p-1.5 text-[#4E5C2E] hover:bg-[#F1EBDB]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveCustomer} className="mt-4 space-y-4">
              {formError && (
                <div className="rounded-lg border border-[#B55835]/40 bg-[#F8E9DF] px-3.5 py-2.5 text-xs font-medium text-[#964427]">
                  {formError}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Nome completo / Razão social *
                  </label>
                  <input
                    type="text"
                    required
                    value={customerForm.name}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, name: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Perfil do cliente
                  </label>
                  <select
                    value={customerForm.personType}
                    disabled={!!editingCustomerId && !canManageCreditAndLgpd}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        personType: e.target.value as PersonType,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm disabled:bg-[#FAF6EC]"
                  >
                    <option value="PF">Pessoa Física (Tutor / Consumidor)</option>
                    <option value="PRODUTOR_RURAL">Produtor Rural</option>
                    <option value="PJ">Pessoa Jurídica</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    CPF / CNPJ
                  </label>
                  <input
                    type="text"
                    disabled={!!editingCustomerId && !canManageCreditAndLgpd}
                    value={customerForm.document}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, document: e.target.value })
                    }
                    placeholder="000.000.000-00"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm disabled:bg-[#FAF6EC]"
                  />
                </div>

                {customerForm.personType === 'PRODUTOR_RURAL' && (
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-[#4E5C2E]">
                      Inscrição Estadual (Produtor Rural)
                    </label>
                    <input
                      type="text"
                      disabled={!!editingCustomerId && !canManageCreditAndLgpd}
                      value={customerForm.stateRegistration}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          stateRegistration: e.target.value,
                        })
                      }
                      className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    WhatsApp *
                  </label>
                  <input
                    type="text"
                    required
                    value={customerForm.whatsapp}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, whatsapp: e.target.value })
                    }
                    placeholder="(16) 99999-9999"
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    E-mail
                  </label>
                  <input
                    type="email"
                    value={customerForm.email}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, email: e.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
              </div>

              {/* Endereco com CEP */}
              <div className="border-t border-[#DFD6BE] pt-3">
                <p className="text-xs font-semibold text-[#2C3618]">Endereço</p>
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-6">
                  <div className="sm:col-span-2 flex gap-2">
                    <input
                      type="text"
                      value={customerForm.cep}
                      onChange={(e) =>
                        setCustomerForm({ ...customerForm, cep: e.target.value })
                      }
                      placeholder="CEP (ex: 14020-260)"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                    <button
                      type="button"
                      onClick={handleLookupCep}
                      disabled={cepLoading}
                      className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] px-3 py-2 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] whitespace-nowrap cursor-pointer"
                    >
                      {cepLoading ? '...' : 'Buscar'}
                    </button>
                  </div>
                  <div className="sm:col-span-3">
                    <input
                      type="text"
                      value={customerForm.street}
                      onChange={(e) =>
                        setCustomerForm({ ...customerForm, street: e.target.value })
                      }
                      placeholder="Rua / Estrada"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-1">
                    <input
                      type="text"
                      value={customerForm.number}
                      onChange={(e) =>
                        setCustomerForm({ ...customerForm, number: e.target.value })
                      }
                      placeholder="Nº / Km"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <input
                      type="text"
                      value={customerForm.neighborhood}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          neighborhood: e.target.value,
                        })
                      }
                      placeholder="Bairro"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <input
                      type="text"
                      value={customerForm.city}
                      onChange={(e) =>
                        setCustomerForm({ ...customerForm, city: e.target.value })
                      }
                      placeholder="Cidade"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-1">
                    <input
                      type="text"
                      maxLength={2}
                      value={customerForm.state}
                      onChange={(e) =>
                        setCustomerForm({ ...customerForm, state: e.target.value })
                      }
                      placeholder="UF"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm uppercase"
                    />
                  </div>
                  <div className="sm:col-span-6">
                    <input
                      type="text"
                      value={customerForm.ruralReference}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          ruralReference: e.target.value,
                        })
                      }
                      placeholder="Ponto de referência para entrega urbana ou zona rural"
                      className="w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                    />
                  </div>
                </div>
              </div>

              {/* Consentimento LGPD separado */}
              <div className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3.5 space-y-2">
                <label className="flex items-start gap-2.5 text-xs text-[#2C3618] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={customerForm.marketingConsent}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        marketingConsent: e.target.checked,
                        consentDate: e.target.checked
                          ? customerForm.consentDate || todayIsoDate()
                          : '',
                      })
                    }
                    className="mt-0.5 h-4 w-4 accent-[#3D4C20]"
                  />
                  <span>
                    <strong>Consentimento de marketing (LGPD):</strong> o cliente autoriza o envio de lembretes de recompra, vacinas e ofertas via WhatsApp.
                  </span>
                </label>

                {customerForm.marketingConsent && (
                  <div className="grid grid-cols-2 gap-2 pl-6">
                    <input
                      type="date"
                      value={customerForm.consentDate}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          consentDate: e.target.value,
                        })
                      }
                      className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                    />
                    <input
                      type="text"
                      value={customerForm.consentOrigin}
                      onChange={(e) =>
                        setCustomerForm({
                          ...customerForm,
                          consentOrigin: e.target.value,
                        })
                      }
                      placeholder="Origem (Balcão, Loja On-line...)"
                      className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                    />
                  </div>
                )}
              </div>

              {canManageCreditAndLgpd && (
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Limite para venda a prazo / fiado (R$)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="10"
                    value={customerForm.creditLimit}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        creditLimit: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-48 rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
                  <p className="mt-1 text-xs text-[#4E5C2E]">
                    O caixa recusa venda no crediário que passe deste valor, somado ao que o cliente já deve. Com 0, não há limite.
                  </p>
                </div>
              )}

              <div className="flex justify-end gap-2.5 border-t border-[#DFD6BE] pt-4">
                <button
                  type="button"
                  onClick={() => setShowCustomerModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm font-medium text-[#4E5C2E] hover:bg-[#F1EBDB] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-5 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar cliente'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
